import { createHash, createHmac, generateKeyPairSync, randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { afterEach, describe, expect, it, vi } from "vitest";
import { setRepositories, signHandoff, signSession, type RepoTarget, type SetupProgress } from "@autopilot/core";
import type { SeenRepository } from "@autopilot/core/security";
import { KeyedSecret } from "@autopilot/connectors/aws-sm";
import { parseSecrets } from "../src/config";
import {
  APP_PERMISSIONS,
  MANIFEST_PERMISSIONS,
  appPermissionsUrl,
  SETUP_KEY,
  addressOf,
  appManifest,
  applySetup,
  isPublicHttps,
  manifestAction,
} from "../src/first-run";
import { handle } from "../src/handler";
import type { Deps, ObjectStorePort } from "../src/ports";
import type { SelfcheckResult } from "../src/selfcheck";
import { ATTEMPT_COOKIE, PLAIN_ATTEMPT_COOKIE } from "../src/signin";
import { configStore } from "../src/store";
import { credentialChecks } from "../src/web/settings/connector-checks";
import { CONNECTORS_KEY } from "../src/web/settings/connector-config";
import { teamOrg } from "../src/web/team/members";
import type { ConditionalObjects } from "../src/web/settings/lease";
import { NOW, RUN_KEY, checkedKey, http, httpEvent, noted, securityPortWith, setup, taggedObjects } from "./world";

/**
 * First-run setup: a new install, with no GitHub App, set up from its own /setup page. Secrets
 * Manager, the bucket, GitHub and Linear are stand-ins; no value here is a literal, each is made
 * at run time from parts, as this repository is scanned for secrets.
 */

const ADDRESS = "http://localhost:8080";
const PERSON = { id: 5151, login: "first-admin", name: "First Admin", avatarUrl: null };
const OTHER = { id: 6262, login: "someone-else", name: "Someone Else", avatarUrl: null };
const NOW_SECONDS = NOW / 1000;

const alnum = (length: number) => randomBytes(length).toString("base64").replace(/[^A-Za-z0-9]/g, "a").slice(0, length);
const PEM = generateKeyPairSync("rsa", { modulusLength: 2048 }).privateKey.export({ type: "pkcs1", format: "pem" }).toString();
const made = {
  clientSecret: () => alnum(40),
  webhookSecret: () => alnum(32),
  linearKey: () => ["lin", "api", alnum(40)].join("_"),
  claudeToken: () => ["sk", "ant", "oat01", alnum(60)].join("-"),
};

/** A Secrets Manager secret, as the SDK's client sends to it. `start` null: made without a value. */
function fakeSecret(start: Record<string, string> | null) {
  const versions: { id: string; text: string; created: Date }[] = [];
  let clock = NOW - 3_600_000;
  const put = (text: string) => {
    clock += 1000;
    const id = `v-${versions.length + 1}`;
    versions.push({ id, text, created: new Date(clock) });
    return id;
  };
  if (start) put(JSON.stringify(start));
  const client = {
    send: async (command: { constructor: { name: string }; input: { VersionId?: string; SecretString?: string } }) => {
      const name = command.constructor.name;
      if (name === "GetSecretValueCommand") {
        const version = command.input.VersionId ? versions.find((one) => one.id === command.input.VersionId) : versions.at(-1);
        if (!version) throw Object.assign(new Error("not found"), { name: "ResourceNotFoundException" });
        return { SecretString: version.text, VersionId: version.id, CreatedDate: version.created };
      }
      if (name === "PutSecretValueCommand") return { VersionId: put(command.input.SecretString ?? "") };
      throw new Error(`unexpected ${name}`);
    },
  };
  const value = () => (versions.length === 0 ? {} : (JSON.parse(versions.at(-1)!.text) as Record<string, string>));
  return { client: client as never, versions, value };
}

const REPOS: SeenRepository[] = ["api", "Mobile.App"].map((name, i) => ({
  id: 100 + i,
  owner: "example-org",
  name,
  fullName: `example-org/${name}`,
  defaultBranch: "main",
  private: true,
  archived: false,
  installationId: 77,
  language: null,
  pushedAt: null,
}));

/**
 * A new install: no GitHub App, an empty control secret and worker secret, a bucket in memory,
 * GitHub that makes an App from GOOD_CODE, and Linear that knows the team ENG. `app`: an install
 * set up by hand, as production is.
 */
function scene(options: { app?: boolean } = {}) {
  const world = setup({ web: { state: "off" }, person: PERSON });
  const { deps } = world;
  const tagged = taggedObjects();
  const objects: ObjectStorePort & ConditionalObjects = {
    getJsonTagged: tagged.getJsonTagged,
    putJsonIf: tagged.putJsonIf,
    getJson: async (key) => structuredClone(tagged.saved.get(checkedKey(key)) ?? null),
    putJson: async (key, value) => void tagged.saved.set(checkedKey(key), structuredClone(value)),
    uploadUrl: async () => "https://example.com/upload",
    downloadUrl: async () => "https://example.com/download",
  };
  const control = fakeSecret(options.app ? { GITHUB_APP_ID: "4321", GITHUB_APP_PRIVATE_KEY: PEM, RUN_TOKEN_KEY: RUN_KEY } : null);
  const worker = fakeSecret(null);
  const app = { clientSecret: made.clientSecret(), webhookSecret: made.webhookSecret(), good: alnum(20) };
  const asked: string[] = [];
  const answer = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
  deps.fetchGitHub = async (url) => {
    asked.push(url);
    if (url === `https://api.github.com/app-manifests/${app.good}/conversions`) {
      return answer(201, {
        id: 98765,
        slug: "autopilot-k3x9q2",
        name: "Autopilot k3x9q2",
        node_id: "node",
        owner: { login: "example-org", type: "Organization" },
        client_id: "Iv23liMadeUpClientId",
        client_secret: app.clientSecret,
        webhook_secret: app.webhookSecret,
        pem: PEM,
      });
    }
    return answer(404, { message: "Not Found" });
  };
  const linearAsked: string[] = [];
  const checks = credentialChecks(async (url, init) => {
    if (url !== "https://api.linear.app/graphql") throw new Error(`unexpected request to ${url}`);
    const team = (JSON.parse(String(init?.body)) as { variables: { team: string } }).variables.team;
    linearAsked.push(team);
    return answer(200, { data: { viewer: { id: "viewer-1" }, teams: { nodes: team === "ENG" ? [{ key: "ENG" }] : [] } } });
  });
  deps.env.teamKey = "";
  deps.secrets = async () => parseSecrets(control.value());
  deps.ui = {
    ...deps.ui,
    objects,
    store: configStore(objects),
    connectors: {
      control: new KeyedSecret("control", control.client),
      worker: new KeyedSecret("worker", worker.client),
      writes: objects,
      checks,
      workerRequired: ["CLAUDE_CODE_OAUTH_TOKEN"],
    },
    security: securityPortWith(null, REPOS),
  };
  const logged: string[] = [];
  vi.spyOn(console, "log").mockImplementation((line: unknown) => void logged.push(String(line)));
  const answers: string[] = [];
  const call = async (method: string, path: string, body?: unknown, headers: Record<string, string> = {}) => {
    const response = await http(
      httpEvent(method, path, body === undefined ? "" : JSON.stringify(body), { origin: ADDRESS, "content-type": "application/json", ...headers }),
      deps,
    );
    answers.push(JSON.stringify(response));
    return { status: response.statusCode, body: JSON.parse(response.body || "null") as Record<string, unknown>, response };
  };
  /** The code as the log printed it. */
  const code = () => {
    const line = logged.find((one) => one.startsWith("Autopilot is not set up yet."));
    return /enter ([0-9A-Z-]+)$/.exec(line ?? "")?.[1] ?? "";
  };
  const runKey = () => control.value().RUN_TOKEN_KEY ?? "";
  const sessionOf = (who: typeof PERSON) => signSession({ v: 1, ...who, exp: NOW_SECONDS + 3600 }, runKey());
  return { world, deps, tagged, control, worker, app, asked, linearAsked, logged, answers, call, code, runKey, sessionOf };
}

type Scene = ReturnType<typeof scene>;

afterEach(() => {
  vi.restoreAllMocks();
});

/** Steps 1 and 2: the code, then GitHub makes the App. Answers the progress GitHub's step ends with. */
async function makeTheApp(s: Scene, org: string | null = "example-org"): Promise<SetupProgress> {
  await s.call("GET", "/health");
  const started = await s.call("POST", "/api/setup/github/start", { code: s.code(), address: ADDRESS, org });
  expect(started.status).toBe(200);
  const state = new URL(started.body.action as string).searchParams.get("state")!;
  const back = await s.call("POST", "/api/setup/github/finish", { code: s.code(), githubCode: s.app.good, state });
  expect(back.status).toBe(200);
  return back.body as unknown as SetupProgress;
}

/** What the web app makes before a sign-in: a secret, and its hash. */
const SECRET = "tab-secret-0123456789-abcdefghijklmnopqrstu";
const CHALLENGE = createHash("sha256").update(SECRET).digest("base64url");

/** Step three of signing in, as the setup page makes it: with the setup code. */
const signIn = (s: Scene, who: typeof PERSON, setupCode?: string) =>
  s.call("POST", "/auth/session", {
    handoff: signHandoff({ v: 1, ...who, challenge: CHALLENGE, exp: NOW_SECONDS + 120 }, s.runKey()),
    secret: SECRET,
    ...(setupCode === undefined ? {} : { setup: setupCode }),
  });

describe("the GitHub App's manifest", () => {
  /** The permission table of docs/connectors.md, as GitHub names each permission and access. */
  function documented(): Record<string, string> {
    const names: Record<string, string> = {
      "Repository: Actions": "actions",
      "Repository: Checks": "checks",
      "Repository: Commit statuses": "statuses",
      "Repository: Contents": "contents",
      "Repository: Metadata": "metadata",
      "Repository: Pull requests": "pull_requests",
      "Repository: Dependabot alerts": "vulnerability_alerts",
      "Repository: Workflows": "workflows",
      "Organization: Members": "members",
      "Account: Email addresses": "email_addresses",
    };
    const doc = readFileSync(new URL("../../../docs/connectors.md", import.meta.url), "utf8");
    const rows = [...doc.matchAll(/^\s*\| ((?:Repository|Organization|Account): [^|]+?) \| ([^|]+?) \|$/gm)];
    expect(rows.length).toBeGreaterThan(5);
    const permissions: Record<string, string> = {};
    for (const [, label, access] of rows) {
      const name = names[label!];
      expect(name, `docs/connectors.md lists ${label}, which the test does not know`).toBeDefined();
      if (access!.startsWith("No access")) continue;
      permissions[name!] = access!.startsWith("Read and write") ? "write" : access!.startsWith("Read-only") ? "read" : `unknown: ${access}`;
    }
    return permissions;
  }

  it("asks for exactly the permissions docs/connectors.md lists, and no event", () => {
    const manifest = appManifest("https://autopilot.example.com", "abc234");
    expect(APP_PERMISSIONS).toEqual(documented());
    // GitHub refuses a manifest that asks for an account permission: those are added by hand.
    const { email_addresses: _account, ...repositoryAndOrganization } = documented();
    expect(manifest.default_permissions).toEqual(repositoryAndOrganization);
    expect(MANIFEST_PERMISSIONS).toEqual(repositoryAndOrganization);
    expect(manifest.default_permissions).not.toHaveProperty("email_addresses");
    expect(manifest.default_permissions).not.toHaveProperty("workflows");
    expect(manifest.default_events).toEqual([]);
  });

  it("takes every address from the one address given, and is the owner's alone", () => {
    const address = "https://autopilot.example.com";
    expect(appManifest(address, "abc234")).toEqual({
      name: "Autopilot abc234",
      url: address,
      description: expect.any(String),
      hook_attributes: { url: `${address}/webhooks/github`, active: true },
      redirect_url: `${address}/setup/github`,
      callback_urls: [`${address}/auth/callback`],
      setup_url: `${address}/setup`,
      setup_on_update: false,
      request_oauth_on_install: false,
      public: false,
      default_permissions: MANIFEST_PERMISSIONS,
      default_events: [],
    });
    const local = appManifest(ADDRESS, "abc234");
    for (const url of [local.url, local.redirect_url, local.setup_url, ...(local.callback_urls as string[])]) {
      expect(String(url).startsWith(ADDRESS)).toBe(true);
    }
    // GitHub refuses a webhook address it cannot reach, so a local one has none at all.
    expect(local).not.toHaveProperty("hook_attributes");
  });

  it("links to the App's permissions page, an organization's or a person's", () => {
    expect(appPermissionsUrl("autopilot-abc234", "example-org", true)).toBe(
      "https://github.com/organizations/example-org/settings/apps/autopilot-abc234/permissions",
    );
    expect(appPermissionsUrl("autopilot-abc234", "someone", false)).toBe(
      "https://github.com/settings/apps/autopilot-abc234/permissions",
    );
  });

  it("sends GitHub's sign-in and webhook to the API's own address where the web app reaches it on another", () => {
    const manifest = appManifest("https://autopilot.example.com", "abc234", "https://api.example.com");
    expect(manifest).toMatchObject({
      url: "https://autopilot.example.com",
      redirect_url: "https://autopilot.example.com/setup/github",
      setup_url: "https://autopilot.example.com/setup",
      callback_urls: ["https://api.example.com/auth/callback"],
      hook_attributes: { url: "https://api.example.com/webhooks/github", active: true },
    });
  });

  it("keeps the webhook off unless GitHub can reach the address over https", () => {
    for (const address of ["https://autopilot.example.com", "https://ci.acme.dev:8443", "https://203.0.113.9"]) {
      expect(isPublicHttps(address), address).toBe(true);
      expect((appManifest(address, "abc234").hook_attributes as { active: boolean }).active).toBe(true);
    }
    for (const address of [
      "http://autopilot.example.com",
      "https://localhost:8080",
      "https://autopilot.local",
      "https://box",
      "https://10.0.0.4",
      "https://192.168.1.20:8080",
      "https://172.20.0.3",
      "https://127.0.0.1",
      "https://[::1]:8080",
      "https://[fd00::1]",
    ]) {
      expect(isPublicHttps(address), address).toBe(false);
      expect(appManifest(address, "abc234")).not.toHaveProperty("hook_attributes");
    }
  });

  it("goes to the person's own account, or to the organization typed", () => {
    expect(manifestAction(null, "s1")).toBe("https://github.com/settings/apps/new?state=s1");
    expect(manifestAction("example-org", "s1")).toBe("https://github.com/organizations/example-org/settings/apps/new?state=s1");
  });

  it("takes an address only as a browser writes it", () => {
    expect(addressOf("https://autopilot.example.com/")).toBe("https://autopilot.example.com");
    expect(addressOf(" http://localhost:8080 ")).toBe("http://localhost:8080");
    for (const wrong of ["autopilot.example.com", "ftp://example.com", "https://example.com/app", "https://example.com?x=1", "https://user:pw@example.com", "javascript:alert(1)"]) {
      expect(addressOf(wrong), wrong).toBeNull();
    }
  });
});

describe("the setup code", () => {
  it("is made once at first start and printed in the log, the same at every start", async () => {
    const s = scene();
    await s.call("GET", "/health");
    expect(s.logged).toHaveLength(1);
    expect(s.logged[0]).toMatch(/^Autopilot is not set up yet\. Open Autopilot's address followed by \/setup and enter [0-9A-Z]{4}-[0-9A-Z]{4}-[0-9A-Z]{4}$/);
    const kept = s.tagged.saved.get(SETUP_KEY) as { code: string };
    expect(s.code().replaceAll("-", "")).toBe(kept.code);
    // Printed once by this copy, however many calls come.
    await s.call("GET", "/health");
    expect(s.logged).toHaveLength(1);
    // Another copy, or the same server started again: the same code.
    const again: Deps = { ...s.deps, webMemory: { ...s.deps.webMemory } };
    const lines: string[] = [];
    await applySetup(again, (line) => lines.push(line));
    expect(lines).toEqual([s.logged[0]]);
    // Once an address is known, the line names it.
    await s.call("POST", "/api/setup/github/start", { code: s.code(), address: ADDRESS, org: null });
    const later: string[] = [];
    await applySetup({ ...s.deps, webMemory: { ...s.deps.webMemory } }, (line) => later.push(line));
    expect(later).toEqual([`Autopilot is not set up yet. Open ${ADDRESS}/setup and enter ${s.code()}`]);
  });

  it("lets nothing in without it, and takes it however it is typed", async () => {
    const s = scene();
    await s.call("GET", "/health");
    expect((await s.call("GET", "/api/setup")).body).toEqual({ setup: "open" });
    const wrong = s.code().replace(/^./, (first) => (first === "A" ? "B" : "A"));
    for (const path of ["/api/setup/state", "/api/setup/github/start", "/api/setup/github/finish", "/api/setup/finish"]) {
      const refused = await s.call("POST", path, { code: wrong, address: ADDRESS, org: null, githubCode: s.app.good, state: "x" });
      expect(refused, path).toMatchObject({ status: 403, body: { error: "wrong code" } });
    }
    expect((await s.call("POST", "/api/setup/state", {})).status).toBe(400);
    expect(s.asked).toEqual([]);
    expect(noted(s.deps)).toContain("setup | turned away a wrong setup code");
    const typed = s.code().toLowerCase().replaceAll("-", " ");
    const opened = await s.call("POST", "/api/setup/state", { code: typed });
    expect(opened).toMatchObject({
      status: 200,
      body: { address: null, github: null, admin: null, linear: false, claude: false, codex: false, done: false },
    });
  });

  it("is never made, asked for or printed where the install has its GitHub App: production never sees setup", async () => {
    const s = scene({ app: true });
    const webBefore = s.deps.env.web;
    await s.call("GET", "/health");
    expect((await s.call("GET", "/api/setup")).body).toEqual({ setup: "closed" });
    expect(await s.call("POST", "/api/setup/state", { code: "AAAA-BBBB-CCCC" })).toMatchObject({ status: 409, body: { error: "setup is done" } });
    expect(await s.call("POST", "/api/setup/github/start", { code: "AAAA-BBBB-CCCC", address: ADDRESS, org: null })).toMatchObject({ status: 409 });
    expect(s.logged).toEqual([]);
    expect(s.tagged.saved.has(SETUP_KEY)).toBe(false);
    expect(s.deps.env.web).toBe(webBefore);
    expect(s.control.versions).toHaveLength(1);
  });
});

describe("GitHub makes the App", () => {
  it("sends the manifest, trades GitHub's code for the App, and keeps its secrets in the control secret only", async () => {
    const s = scene();
    await s.call("GET", "/health");
    const started = await s.call("POST", "/api/setup/github/start", { code: s.code(), address: `${ADDRESS}/`, org: "example-org" });
    expect(started.status).toBe(200);
    const action = new URL(started.body.action as string);
    expect(`${action.origin}${action.pathname}`).toBe("https://github.com/organizations/example-org/settings/apps/new");
    const manifest = JSON.parse(started.body.manifest as string) as Record<string, unknown>;
    expect(manifest).toMatchObject({ url: ADDRESS, callback_urls: [`${ADDRESS}/auth/callback`], redirect_url: `${ADDRESS}/setup/github`, default_permissions: MANIFEST_PERMISSIONS });
    expect(manifest.name).toMatch(/^Autopilot [a-z0-9]{6}$/);
    // The address is the web app's from now on, though the environment named none.
    expect(s.deps.env.web).toEqual({ state: "on", config: { origin: ADDRESS, adminIds: [] } });

    const state = action.searchParams.get("state")!;
    expect(await s.call("POST", "/api/setup/github/finish", { code: s.code(), githubCode: s.app.good, state: `${state}x` })).toMatchObject({
      status: 409,
      body: { error: "not this setup" },
    });
    expect(s.asked).toEqual([]);
    const back = await s.call("POST", "/api/setup/github/finish", { code: s.code(), githubCode: s.app.good, state });
    expect(back).toMatchObject({
      status: 200,
      body: {
        address: ADDRESS,
        github: {
          name: "Autopilot k3x9q2",
          owner: "example-org",
          organization: true,
          installUrl: "https://github.com/apps/autopilot-k3x9q2/installations/new",
          repositories: 2,
        },
        admin: null,
      },
    });
    const secret = s.control.value();
    expect(secret).toMatchObject({
      GITHUB_APP_ID: "98765",
      GITHUB_APP_PRIVATE_KEY: PEM.trim(),
      GITHUB_APP_CLIENT_SECRET: s.app.clientSecret,
      GITHUB_WEBHOOK_SECRET: s.app.webhookSecret,
    });
    expect(secret.RUN_TOKEN_KEY).toMatch(/^[0-9a-f]{64}$/);
    // Settings shows the App as saved by setup, as its own saves are shown.
    const record = s.tagged.saved.get(CONNECTORS_KEY) as { fields: Record<string, { set: boolean; by: string; shown: string | null }> };
    expect(record.fields["github-app"]).toMatchObject({ set: true, by: "setup", shown: "98765" });
    expect(record.fields["github-client-secret"]).toMatchObject({ set: true, by: "setup" });
    // Setup stays open: the first admin has yet to sign in.
    expect((await s.call("GET", "/api/setup")).body).toEqual({ setup: "open" });
    // Never in an answer, a note, the bucket or the log.
    const everywhere = [...s.answers, noted(s.deps).join("\n"), JSON.stringify([...s.tagged.saved.entries()]), s.logged.join("\n")].join("\n");
    for (const value of [s.app.clientSecret, s.app.webhookSecret, secret.RUN_TOKEN_KEY!, PEM.split("\n")[1]!]) {
      expect(everywhere).not.toContain(value);
    }
    // A reload of GitHub's page back: the App is made, and nothing is asked again.
    const reloaded = await s.call("POST", "/api/setup/github/finish", { code: s.code(), githubCode: s.app.good, state });
    expect(reloaded.status).toBe(200);
    expect(s.asked).toHaveLength(1);
    expect(await s.call("POST", "/api/setup/github/start", { code: s.code(), address: ADDRESS, org: null })).toMatchObject({ status: 409, body: { error: "the app is made" } });
  });

  it("says whether the App's owner is an organization, and nothing when setup did not keep it", async () => {
    const s = scene();
    expect((await makeTheApp(s)).github).toMatchObject({ owner: "example-org", organization: true });
    const kept = s.tagged.saved.get(SETUP_KEY) as { app: { organization?: boolean } };
    kept.app.organization = false;
    expect(((await s.call("POST", "/api/setup/state", { code: s.code() })).body.github as Record<string, unknown>).organization).toBe(false);
    // An App setup made before it kept this: the page is told nothing either way.
    delete kept.app.organization;
    const github = (await s.call("POST", "/api/setup/state", { code: s.code() })).body.github as Record<string, unknown>;
    expect(github.owner).toBe("example-org");
    expect("organization" in github).toBe(false);
  });

  it("calls back to the API's own address where the web app is on another, as on AWS", async () => {
    const s = scene();
    await s.call("GET", "/health");
    const web = "https://autopilot.example.com";
    const api = "https://api.example.com";
    expect(await s.call("POST", "/api/setup/github/start", { code: s.code(), address: web, org: null, api: "not an address" })).toMatchObject({ status: 400 });
    const started = await s.call("POST", "/api/setup/github/start", { code: s.code(), address: web, org: null, api }, { origin: web });
    const manifest = JSON.parse(started.body.manifest as string) as Record<string, unknown>;
    expect(manifest).toMatchObject({ url: web, redirect_url: `${web}/setup/github`, callback_urls: [`${api}/auth/callback`] });
    const state = new URL(started.body.action as string).searchParams.get("state")!;
    await s.call("POST", "/api/setup/github/finish", { code: s.code(), githubCode: s.app.good, state }, { origin: web });
    expect(s.deps.env.web).toEqual({ state: "on", config: { origin: web, adminIds: [] } });
    const signIn = await http(
      httpEvent("POST", "/auth/start", `challenge=${CHALLENGE}`, { origin: web, "content-type": "application/x-www-form-urlencoded" }),
      s.deps,
    );
    const onward = new URL(/content="0;url=([^"]+)"/.exec(signIn.body)![1]!.replaceAll("&amp;", "&"));
    expect(onward.searchParams.get("redirect_uri")).toBe(`${api}/auth/callback`);
    expect(signIn.cookies![0]!.startsWith(`${ATTEMPT_COOKIE}=`)).toBe(true);
  });

  it("says so when GitHub no longer has the App's details, and saves nothing", async () => {
    const s = scene();
    await s.call("GET", "/health");
    const started = await s.call("POST", "/api/setup/github/start", { code: s.code(), address: ADDRESS, org: null });
    const state = new URL(started.body.action as string).searchParams.get("state")!;
    expect(await s.call("POST", "/api/setup/github/finish", { code: s.code(), githubCode: "spent0code", state })).toMatchObject({
      status: 409,
      body: { error: "github no longer has it" },
    });
    expect(s.control.versions).toHaveLength(0);
    expect(await s.call("POST", "/api/setup/github/start", { code: s.code(), address: "not an address", org: null })).toMatchObject({ status: 400, body: { error: "not an address" } });
    expect(await s.call("POST", "/api/setup/github/start", { code: s.code(), address: ADDRESS, org: "-bad-" })).toMatchObject({ status: 400, body: { error: "not an organization" } });
  });

  it("takes GitHub's webhook only when it is signed with the App's webhook secret", async () => {
    const s = scene();
    await makeTheApp(s);
    const body = JSON.stringify({ zen: "Keep it logically awesome.", hook_id: 1 });
    const signed = (secret: string) => `sha256=${createHmac("sha256", secret).update(body).digest("hex")}`;
    const post = (signature: string) =>
      http(httpEvent("POST", "/webhooks/github", body, { "x-hub-signature-256": signature, "x-github-event": "ping" }), s.deps);
    expect((await post(signed(s.app.webhookSecret))).statusCode).toBe(204);
    expect((await post(signed("not-the-secret"))).statusCode).toBe(401);
    expect((await post("")).statusCode).toBe(401);
  });
});

describe("the first admin, and the end of setup", () => {
  it("makes whoever signs in with the code the first admin, and nobody else", async () => {
    const s = scene();
    await makeTheApp(s);
    // Without the code, the team's rules decide: nobody is in the organization's list yet.
    expect((await signIn(s, PERSON)).status).toBe(403);
    const first = await signIn(s, PERSON, s.code());
    expect(first).toMatchObject({ status: 200, body: { session: { login: PERSON.login, role: "admin" } } });
    expect(s.deps.env.web).toEqual({ state: "on", config: { origin: ADDRESS, adminIds: [PERSON.id] } });
    // An account set at install from now on: in, with or without the code.
    expect((await signIn(s, PERSON)).body).toMatchObject({ session: { role: "admin" } });
    // The code does not make a second one.
    expect((await signIn(s, OTHER, s.code())).status).toBe(403);
    expect((await signIn(s, OTHER, "wrong")).status).toBe(403);
    const session = await s.call("GET", "/api/session", undefined, { authorization: `Bearer ${first.body.token as string}` });
    expect(session).toMatchObject({ status: 200, body: { login: PERSON.login, role: "admin" } });
    expect(await s.call("POST", "/api/setup/state", { code: s.code() })).toMatchObject({ body: { admin: PERSON.login } });
  });

  it("signs in through the address setup saved, with a cookie a plain http address keeps, and comes back to setup", async () => {
    const s = scene();
    await makeTheApp(s);
    const started = await http(
      httpEvent("POST", "/auth/start", `challenge=${CHALLENGE}`, { origin: ADDRESS, "content-type": "application/x-www-form-urlencoded" }, "localhost:8080"),
      s.deps,
    );
    expect(started.statusCode).toBe(200);
    const onward = new URL(/content="0;url=([^"]+)"/.exec(started.body)![1]!.replaceAll("&amp;", "&"));
    expect(onward.searchParams.get("redirect_uri")).toBe(`${ADDRESS}/auth/callback`);
    expect(onward.searchParams.get("client_id")).toBe("Iv23liMadeUpClientId");
    const cookie = started.cookies![0]!;
    expect(cookie.startsWith(`${PLAIN_ATTEMPT_COOKIE}=`)).toBe(true);
    expect(cookie).not.toContain("Secure");
    expect(cookie).not.toContain(ATTEMPT_COOKIE);
    const back = await http(
      { ...httpEvent("GET", `/auth/callback?code=from-github&state=${onward.searchParams.get("state")}`, "", {}, "localhost:8080"), cookies: [cookie.split(";")[0]] },
      s.deps,
    );
    expect(back.statusCode).toBe(302);
    expect(back.headers.location!.startsWith(`${ADDRESS}/setup#handoff=`)).toBe(true);
  });

  it("finishes only for the first admin, once GitHub, Linear and Claude are done; spends the code and sets the repositories", async () => {
    const s = scene();
    await makeTheApp(s);
    expect(await s.call("POST", "/api/setup/finish", { code: s.code() })).toMatchObject({ status: 401, body: { error: "sign in first" } });
    const token = (await signIn(s, PERSON, s.code())).body.token as string;
    const asAdmin = { authorization: `Bearer ${token}` };
    expect(await s.call("POST", "/api/setup/finish", { code: s.code() }, { authorization: `Bearer ${s.sessionOf(OTHER)}` })).toMatchObject({
      status: 403,
      body: { error: "not the first admin" },
    });
    expect(await s.call("POST", "/api/setup/finish", { code: s.code() }, asAdmin)).toMatchObject({ status: 409, body: { error: "not finished" } });

    // Settings' own forms, as the first admin. A new install has no team: the key is checked alone.
    expect(await s.call("POST", "/api/settings/connectors/linear-api-key/save", { value: made.linearKey() }, asAdmin)).toMatchObject({ status: 200 });
    expect(s.linearAsked).toEqual([""]);
    expect(await s.call("POST", "/api/settings/connectors/linear-team/save", { value: "ENG" }, asAdmin)).toMatchObject({ status: 200 });
    expect((await s.call("POST", "/api/setup/state", { code: s.code() })).body).toMatchObject({ linear: true, claude: false });
    // Codex is optional: Claude's token saves alone.
    expect(await s.call("POST", "/api/settings/connectors/claude-token/save", { value: made.claudeToken() }, asAdmin)).toMatchObject({ status: 200 });
    expect(Object.keys(s.worker.value())).toEqual(["CLAUDE_CODE_OAUTH_TOKEN"]);

    const done = await s.call("POST", "/api/setup/finish", { code: s.code() }, asAdmin);
    expect(done).toMatchObject({ status: 200, body: { linear: true, claude: true, codex: false, done: true, admin: PERSON.login } });
    // What the install seed would have held is set: the team above, and the App's repositories.
    expect(s.tagged.saved.get("config/repositories.json")).toMatchObject({
      by: "autopilot",
      seeded: true,
      repositories: [
        { owner: "example-org", name: "api", key: "api", kind: "other", prefix: null, protected: [] },
        { owner: "example-org", name: "Mobile.App", key: "mobile-app", kind: "other" },
      ],
    });
    // Spent: setup is closed for good, and sign-in goes home.
    expect((s.tagged.saved.get(SETUP_KEY) as { spentAt?: string }).spentAt).toBeDefined();
    expect((await s.call("GET", "/api/setup")).body).toEqual({ setup: "closed" });
    expect(await s.call("POST", "/api/setup/state", { code: s.code() })).toMatchObject({ status: 409, body: { error: "setup is done" } });
    expect(await s.call("POST", "/api/setup/finish", { code: s.code() }, asAdmin)).toMatchObject({ status: 409, body: { error: "setup is done" } });
    expect((await signIn(s, OTHER, s.code())).status).toBe(403);
    expect(s.deps.env.web).toEqual({ state: "on", config: { origin: ADDRESS, adminIds: [PERSON.id] } });
  });
});

describe("the organization whose members may sign in", () => {
  const repo = (owner: string, name: string): RepoTarget => ({ prefix: null, owner, name, key: name, kind: "other", what: `The ${owner}/${name} repository`, protected: [] });
  afterEach(() => setRepositories([]));

  it("is the account the App setup made belongs to, however the repositories are ordered or replaced", async () => {
    const s = scene();
    await makeTheApp(s);
    setRepositories([repo("other-org", "tools"), repo("example-org", "api")]);
    expect(await teamOrg(s.deps)).toBe("example-org");
    setRepositories([]);
    expect(await teamOrg(s.deps)).toBe("example-org");
    // Its id unreadable for a moment: still the App setup made.
    const secrets = s.deps.secrets;
    s.deps.secrets = async () => {
      throw new Error("Secrets Manager is throttled");
    };
    expect(await teamOrg(s.deps)).toBe("example-org");
    // Another App put in its place in Settings: setup no longer knows the install's App, and the repositories say, as before.
    s.deps.secrets = async (options) => ({ ...(await secrets(options)), githubAppId: "11111" });
    setRepositories([repo("other-org", "tools"), repo("example-org", "api")]);
    expect(await teamOrg(s.deps)).toBe("other-org");
  });

  it("is the first repository's owner where the install was set up without setup, as production is", async () => {
    const s = scene({ app: true });
    await s.call("GET", "/health");
    setRepositories([]);
    expect(await teamOrg(s.deps)).toBe("");
    setRepositories([repo("other-org", "tools"), repo("example-org", "api")]);
    expect(await teamOrg(s.deps)).toBe("other-org");
  });
});

describe("the self-check of a new install", () => {
  const lacking = async (): Promise<never> => {
    throw new Error("The control secret lacks: GITHUB_APP_ID, GITHUB_APP_PRIVATE_KEY");
  };
  const checked = async (deps: Deps) => {
    const result = (await handle({ kind: "selfcheck" }, deps)) as SelfcheckResult;
    return { result, named: (name: string) => result.checks.find((one) => one.name === name)! };
  };

  it("passes what waits on setup, saying where to finish it, so the deploy goes through", async () => {
    const s = scene();
    s.deps.githubApp = lacking;
    s.deps.linear = lacking;
    await s.call("GET", "/health");
    await s.call("POST", "/api/setup/github/start", { code: s.code(), address: ADDRESS, org: null });
    const { result, named } = await checked(s.deps);
    for (const name of ["control secret", "Linear API key", "GitHub App key"]) {
      expect(named(name), name).toMatchObject({ ok: true, detail: expect.stringMatching(new RegExp(`^setup not finished: open ${ADDRESS}/setup \\(`)) });
    }
    expect(named("ECS cluster").ok).toBe(true);
    expect(result.ok).toBe(true);
  });

  it("fails them as before where the install was set up without setup", async () => {
    const s = scene({ app: true });
    s.deps.githubApp = lacking;
    const { result, named } = await checked(s.deps);
    expect(named("GitHub App key")).toMatchObject({ ok: false, detail: expect.stringContaining("lacks") });
    expect(result.ok).toBe(false);
  });
});
