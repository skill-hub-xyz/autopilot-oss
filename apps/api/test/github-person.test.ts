import { createHash } from "node:crypto";
import { mkdtemp, readFile, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { GITHUB_DISCONNECT_PATH, signSession, type AccountData, type PersonGitHub } from "@autopilot/core";
import { PersonSecrets } from "@autopilot/connectors/aws-sm";
import { FileSecrets, type SecretsClient } from "@autopilot/connectors/file-secrets";
import type { OrgMember } from "@autopilot/connectors/github";
import { GitHubUserError, type UserGrant } from "@autopilot/connectors/github-user";
import type { FetchLike } from "@autopilot/connectors/http";
import type { HttpResponse } from "../src/http";
import type { Deps } from "../src/ports";
import { DOCKER_SECRETS } from "../src/runtime";
import { CHECK_EVERY_MS, IDLE_MS, LEASE_MS, TIDY_EVERY_MS, actAsPerson, githubSecretName, grantLockKey, tidyGrants, whyNot } from "../src/web/team/github-token";
import { refreshMembers } from "../src/web/team/members";
import { PEOPLE_KEY, peopleOf } from "../src/web/team/people";
import type { OwnTokenSecrets } from "../src/web/team/port";
import { NOW, RUN_KEY, http, httpEvent, madeUpOrg, madeUpTokenSecrets, setup, taggedObjects, teamPortWith, type World } from "./world";

/**
 * Autopilot acting as a person on GitHub: the permission GitHub gives at sign-in, kept for a
 * person who is let in, in their own secret under the people's prefix; renewed by one copy at a
 * time; dropped on sign-out, Disconnect, leaving the organization, a refusal, or 30 days without
 * a sign-in; and never anywhere else. GitHub, AWS and the volume are made up, and every token is
 * an obvious stand-in.
 */

const ORIGIN = "https://autopilot.example.com";
const OWNER: OrgMember = { id: 11, login: "org-owner", avatarUrl: null, owner: true };
const DEV: OrgMember = { id: 12, login: "backend-dev", avatarUrl: null, owner: false };
const QA: OrgMember = { id: 13, login: "qa-tester", avatarUrl: null, owner: false };
/** Not in the organization. */
const STRANGER = { id: 99, login: "passer-by" };
const WEB_ON: World["web"] = { state: "on", config: { origin: ORIGIN, adminIds: [OWNER.id] } };
const PREFIX = "example/autopilot/people/";
const SITE = { owner: "acme", name: "site" };
const HOUR = 3_600_000;
const DAY = 24 * HOUR;

// -------------------------------------------------------------------------------------------
// A made-up GitHub: the tokens it takes, and what it was asked.

interface Asked {
  method: string;
  url: string;
  body: string;
  auth: string | null;
}

function madeUpGitHub(now: () => number) {
  /** Access tokens GitHub takes now, by token: whose (GitHub id). */
  const live = new Map<string, number>();
  /** Refresh tokens GitHub takes now: whose, and the access token given with each. */
  const refreshes = new Map<string, { person: number; access: string }>();
  const logins = new Map<number, string>([OWNER, DEV, QA].map((one) => [one.id, one.login]));
  const asked: Asked[] = [];
  let made = 0;
  const github = {
    live,
    refreshes,
    asked,
    refuseRefresh: false,
    /** How long a refresh takes, in ms. */
    refreshMs: 0,
    /** What each person may do: an answer for any call but who am I. */
    answer: null as null | ((asked: Asked) => Response),
    /** A new pair of GitHub's for a person, as sign-in gets it. */
    issue(person: number, refresh = true): UserGrant {
      made++;
      const access = `stand-in-access-${made}`;
      live.set(access, person);
      if (!refresh) return { accessToken: access, accessExpiresAt: null, refreshToken: null, refreshExpiresAt: null };
      const token = `stand-in-refresh-${made}`;
      refreshes.set(token, { person, access });
      return { accessToken: access, accessExpiresAt: now() + 8 * HOUR, refreshToken: token, refreshExpiresAt: now() + 180 * DAY };
    },
    refreshCalls: () => asked.filter((one) => one.url === "https://github.com/login/oauth/access_token").length,
    fetch: (async (url, init) => {
      const headers = (init?.headers ?? {}) as Record<string, string>;
      const one: Asked = { method: init?.method ?? "GET", url, body: typeof init?.body === "string" ? init.body : "", auth: headers.authorization ?? null };
      asked.push(one);
      if (url === "https://github.com/login/oauth/access_token") {
        if (github.refreshMs > 0) await new Promise((done) => setTimeout(done, github.refreshMs));
        const form = new URLSearchParams(one.body);
        const kept = refreshes.get(form.get("refresh_token") ?? "");
        if (github.refuseRefresh || kept === undefined || form.get("grant_type") !== "refresh_token") {
          return Response.json({ error: "bad_refresh_token", error_description: `The refresh token ${form.get("refresh_token")} is not valid.` });
        }
        // A refresh token is taken once, and the access token given with it stops too.
        refreshes.delete(form.get("refresh_token")!);
        live.delete(kept.access);
        const next = github.issue(kept.person);
        return Response.json({ access_token: next.accessToken, expires_in: 28800, refresh_token: next.refreshToken, refresh_token_expires_in: 15897600, scope: "", token_type: "bearer" });
      }
      const token = (one.auth ?? "").replace(/^Bearer /, "");
      const person = live.get(token);
      // GitHub's own words, with what it was sent in them: none of it may reach a note or a page.
      if (person === undefined) return new Response(JSON.stringify({ message: `Bad credentials: ${token}` }), { status: 401 });
      if (url === "https://api.github.com/user") return Response.json({ id: person, login: logins.get(person) ?? "someone" });
      return github.answer ? github.answer(one) : new Response(JSON.stringify({ message: `No answer for ${token}` }), { status: 404 });
    }) as FetchLike,
  };
  return github;
}

// -------------------------------------------------------------------------------------------
// The people's secrets on AWS's shape, and on the volume.

/**
 * Secrets Manager's shape, made up: versions, and reads that lag `lag` reads behind a new
 * version, as Secrets Manager's may.
 */
function awsShaped(lag = 0) {
  const kept = new Map<string, { id: string; text: string; at: number }[]>();
  let behind = 0;
  let made = 0;
  const notFound = () => Object.assign(new Error("Secrets Manager can't find the specified secret."), { name: "ResourceNotFoundException" });
  const marked = () =>
    Object.assign(new Error("You can't perform this operation on the secret because it was marked for deletion."), { name: "InvalidRequestException" });
  const client = {
    kept,
    /** With it, a deleted secret stays on its way out, as AWS deletes in the background, until the set is cleared. */
    background: false,
    going: new Set<string>(),
    send: async (command: { constructor: { name: string }; input: Record<string, unknown> }) => {
      const name = String(command.input.SecretId ?? command.input.Name);
      const versions = kept.get(name);
      if (client.going.has(name)) throw marked();
      if (client.background && command.constructor.name === "DeleteSecretCommand" && versions) {
        kept.delete(name);
        client.going.add(name);
        return {};
      }
      switch (command.constructor.name) {
        case "GetSecretValueCommand": {
          if (!versions) throw notFound();
          const version = behind > 0 && versions.length > 1 ? versions.at(-2)! : versions.at(-1)!;
          if (behind > 0) behind--;
          return { SecretString: version.text, VersionId: version.id, CreatedDate: new Date(version.at) };
        }
        case "PutSecretValueCommand":
          if (!versions) throw notFound();
          versions.push({ id: `v${++made}`, text: String(command.input.SecretString), at: made });
          behind = lag;
          return { VersionId: `v${made}` };
        case "CreateSecretCommand":
          if (versions) throw Object.assign(new Error("exists"), { name: "ResourceExistsException" });
          kept.set(name, [{ id: `v${++made}`, text: String(command.input.SecretString), at: made }]);
          return { VersionId: `v${made}` };
        case "DeleteSecretCommand":
          if (!versions) throw notFound();
          kept.delete(name);
          return {};
        case "DescribeSecretCommand":
          if (!versions) throw notFound();
          return { CreatedDate: new Date(0) };
        default:
          throw new Error(`not a call Autopilot makes: ${command.constructor.name}`);
      }
    },
  };
  return client;
}

/** The team port's people's secrets over PersonSecrets, as port.ts makes them. */
function personSecrets(client: unknown, prefix: string): OwnTokenSecrets {
  const secrets = new PersonSecrets(client as SecretsClient);
  return {
    prefix,
    describe: (name) => secrets.describe(name),
    put: (name, text, description) => secrets.put(name, text, description),
    remove: (name) => secrets.remove(name),
    read: (name, signal) => secrets.read(name, signal),
  };
}

// -------------------------------------------------------------------------------------------
// A copy of the function with a team of three.

type Scene = Awaited<ReturnType<typeof scene>>;

async function scene(options: { secrets?: OwnTokenSecrets; bucket?: ReturnType<typeof taggedObjects>; github?: ReturnType<typeof madeUpGitHub>; clock?: { now: number } } = {}) {
  const clock = options.clock ?? { now: NOW };
  const org = madeUpOrg({ members: [OWNER, DEV, QA] });
  const bucket = options.bucket ?? taggedObjects();
  const secrets = options.secrets ?? madeUpTokenSecrets(PREFIX);
  const github = options.github ?? madeUpGitHub(() => clock.now);
  const made = setup({ web: WEB_ON, clientSecret: "stand-in-client-secret", person: null });
  made.deps.ui.team = teamPortWith(bucket, org, secrets);
  made.deps.now = () => clock.now;
  made.deps.fetchGitHubAsPerson = github.fetch;
  // A real wait, short: two copies at once take turns.
  made.deps.sleep = (ms) => new Promise((done) => setTimeout(done, Math.min(ms, 3)));
  await refreshMembers(made.deps);
  return { ...made, org, bucket, secrets, github, clock };
}

/** Another copy of the function, on the same bucket, secrets, GitHub and clock. */
async function anotherCopy(first: Scene): Promise<Scene> {
  return await scene({ secrets: first.secrets, bucket: first.bucket, github: first.github, clock: first.clock });
}

/** Time goes on; the tick has read the organization meanwhile. */
async function later(s: Scene, ms: number) {
  s.clock.now += ms;
  s.deps.webMemory.membersReadAt = undefined;
  s.deps.webMemory.members = undefined;
  await refreshMembers(s.deps);
}

// The sign-in's three steps, as the browser and the web app make them.
const SECRET = "tab-secret-0123456789-abcdefghijklmnopqrstu";
const CHALLENGE = createHash("sha256").update(SECRET).digest("base64url");
const ONWARD = /<meta http-equiv="refresh" content="0;url=([^"]+)">/;

async function signIn(s: Scene, who: { id: number; login: string }, grant: UserGrant | null) {
  s.world.person = { id: who.id, login: who.login, name: null, avatarUrl: null, grant };
  const start = await http(
    httpEvent("POST", "/auth/start", `challenge=${CHALLENGE}`, { "content-type": "application/x-www-form-urlencoded", origin: ORIGIN }),
    s.deps,
  );
  const onward = new URL(ONWARD.exec(start.body)![1]!.replaceAll("&amp;", "&"));
  const pair = start.cookies![0]!.split(";")[0]!;
  const back = await http({ ...httpEvent("GET", `/auth/callback?code=code-from-github&state=${onward.searchParams.get("state")}`), cookies: [pair] }, s.deps);
  const handoff = (back.headers.location ?? "").split("#handoff=")[1] ?? "";
  const session = await http(
    httpEvent("POST", "/auth/session", JSON.stringify({ handoff, secret: SECRET }), { origin: ORIGIN, "content-type": "application/json" }),
    s.deps,
  );
  return { answers: [start, back, session], onward, session };
}

const sessionOf = (s: Scene, who: { id: number; login: string }, exp = s.clock.now / 1000 + 3600) =>
  signSession({ v: 1, id: who.id, login: who.login, name: null, avatarUrl: null, exp }, RUN_KEY);

const call = (s: Scene, method: string, route: string, who: { id: number; login: string }, body?: unknown) =>
  http(
    httpEvent(method, route, body === undefined ? "" : JSON.stringify(body), {
      origin: ORIGIN,
      authorization: `Bearer ${sessionOf(s, who)}`,
      ...(body === undefined ? {} : { "content-type": "application/json" }),
    }),
    s.deps,
  );

const accountOf = async (s: Scene, who: { id: number; login: string }) => JSON.parse((await call(s, "GET", "/api/settings/account", who)).body) as AccountData;

const peopleNow = (s: Scene) => peopleOf(s.bucket.saved.get(PEOPLE_KEY) ?? null);
const heldFor = (s: Scene, person: number) => (s.secrets as ReturnType<typeof madeUpTokenSecrets>).held.get(githubSecretName(PREFIX, person));
const pairIn = (text: string | undefined) => (text === undefined ? null : (JSON.parse(text) as { gen: number; accessToken: string; refreshToken: string | null }));

/**
 * Everything the function answered, noted or kept in the bucket, as text, with whatever is
 * signed or encoded in it (the hand-off, the session, the cookie) read out too.
 */
function everythingSaid(s: Scene, answers: readonly HttpResponse[] = [], errors: readonly unknown[] = []): string {
  const ops = s.deps.ui.ops.writes as ReturnType<typeof taggedObjects>;
  const said = [
    JSON.stringify(answers),
    JSON.stringify(s.deps.recent.list()),
    JSON.stringify([...s.bucket.saved.entries()]),
    JSON.stringify([...ops.saved.entries()]),
    JSON.stringify(s.launches),
    JSON.stringify(s.comments),
    errors.map((error) => `${String(error)} ${JSON.stringify(error)} ${(error as Error)?.stack ?? ""}`).join("\n"),
  ].join("\n");
  const decoded = [...said.matchAll(/[A-Za-z0-9_-]{16,}/g)].map((found) => Buffer.from(found[0], "base64url").toString("utf8"));
  return `${said}\n${decoded.join("\n")}`;
}

/** Every value of a grant that must never be said. */
const valuesOf = (...grants: UserGrant[]) => grants.flatMap((grant) => [grant.accessToken, ...(grant.refreshToken ? [grant.refreshToken] : [])]);

function expectNoneOf(text: string, values: readonly string[]) {
  for (const value of values) expect(text).not.toContain(value);
}

// -------------------------------------------------------------------------------------------

describe("sign-in keeps the person's GitHub permission", () => {
  it("asks GitHub for an expiring permission with a refresh token", async () => {
    const s = await scene();
    const { onward } = await signIn(s, DEV, s.github.issue(DEV.id));
    expect(onward.searchParams.get("scope")).toBe("offline_access");
  });

  it("keeps the pair for a person let in, in their own secret under the people's prefix, and only what may be shown with them", async () => {
    const s = await scene();
    const grant = s.github.issue(DEV.id);
    const { answers, session } = await signIn(s, DEV, grant);
    expect(session.statusCode).toBe(200);

    const kept = pairIn(heldFor(s, DEV.id));
    expect(kept).toMatchObject({ gen: 1, accessToken: grant.accessToken, refreshToken: grant.refreshToken, accessExpiresAt: grant.accessExpiresAt, refreshExpiresAt: grant.refreshExpiresAt });
    expect(githubSecretName(PREFIX, DEV.id)).toBe("example/autopilot/people/github/12");
    expect(peopleNow(s).people[String(DEV.id)]?.actsAs).toEqual({ state: "connected", login: DEV.login, since: new Date(NOW).toISOString(), check: { at: new Date(NOW).toISOString(), ok: true } });
    // Nothing but the secret holds it: not an answer, a header, the address, the hand-off, the session, a note or a record.
    expectNoneOf(everythingSaid(s, answers), valuesOf(grant));
    // Its own secret, not the one a run asks for: a worker can never be given it.
    expect([...(s.secrets as ReturnType<typeof madeUpTokenSecrets>).held.keys()]).toEqual([githubSecretName(PREFIX, DEV.id)]);
  });

  it("keeps nothing for an account that is not let in, and says nothing of it", async () => {
    const s = await scene();
    const grant = s.github.issue(STRANGER.id);
    const { answers, session } = await signIn(s, STRANGER, grant);
    expect(session.statusCode).toBe(403);
    expect(heldFor(s, STRANGER.id)).toBeUndefined();
    expect((s.secrets as ReturnType<typeof madeUpTokenSecrets>).calls.filter((one) => one.startsWith("put"))).toEqual([]);
    expect(peopleNow(s).people[String(STRANGER.id)]).toBeUndefined();
    expectNoneOf(everythingSaid(s, answers), valuesOf(grant));
  });

  it("drops what step two kept when step three refuses the account", async () => {
    const s = await scene();
    const grant = s.github.issue(DEV.id);
    // Let in at step two; gone from the organization by step three.
    s.world.person = { id: DEV.id, login: DEV.login, name: null, avatarUrl: null, grant };
    const start = await http(httpEvent("POST", "/auth/start", `challenge=${CHALLENGE}`, { "content-type": "application/x-www-form-urlencoded", origin: ORIGIN }), s.deps);
    const onward = new URL(ONWARD.exec(start.body)![1]!.replaceAll("&amp;", "&"));
    const back = await http({ ...httpEvent("GET", `/auth/callback?code=code-from-github&state=${onward.searchParams.get("state")}`), cookies: [start.cookies![0]!.split(";")[0]!] }, s.deps);
    expect(heldFor(s, DEV.id)).toBeDefined();
    s.org.members = [OWNER, QA];
    const handoff = (back.headers.location ?? "").split("#handoff=")[1] ?? "";
    const session = await http(httpEvent("POST", "/auth/session", JSON.stringify({ handoff, secret: SECRET }), { origin: ORIGIN, "content-type": "application/json" }), s.deps);
    expect(session.statusCode).toBe(403);
    expect(heldFor(s, DEV.id)).toBeUndefined();
    expect(peopleNow(s).people[String(DEV.id)]?.actsAs).toBeUndefined();
  });

  it("keeps an answer with no refresh token or no end as it is, and uses it until GitHub refuses it", async () => {
    const s = await scene();
    const grant = s.github.issue(DEV.id, false);
    await signIn(s, DEV, grant);
    expect(pairIn(heldFor(s, DEV.id))).toMatchObject({ accessToken: grant.accessToken, refreshToken: null, accessExpiresAt: null });
    const acts = await actAsPerson(s.deps, DEV, SITE);
    if (!acts.ok) throw new Error(acts.why);
    expect(await acts.github.whoAmI()).toEqual({ id: DEV.id, login: DEV.login });
    // Weeks later, still used as it is: nothing to renew it with.
    await later(s, 9 * DAY);
    expect(await acts.github.whoAmI()).toEqual({ id: DEV.id, login: DEV.login });
    // Taken back on GitHub: nothing to renew it with, so it is dropped, and the person signs in again.
    s.github.live.delete(grant.accessToken);
    const failed = await acts.github.whoAmI().catch((error: unknown) => error);
    expect(whyNot(failed)).toBe("sign_in_again");
    expect(heldFor(s, DEV.id)).toBeUndefined();
    expect(await actAsPerson(s.deps, DEV, SITE)).toEqual({ ok: false, why: "sign_in_again" });
    expect(s.github.refreshCalls()).toBe(0);
  });

  it("lets the person in when it cannot be kept, and Settings says it is not connected", async () => {
    const s = await scene();
    const secrets = s.secrets as ReturnType<typeof madeUpTokenSecrets>;
    secrets.put = async () => {
      throw new Error("Secrets Manager did not answer");
    };
    const grant = s.github.issue(DEV.id);
    const { answers, session } = await signIn(s, DEV, grant);
    expect(session.statusCode).toBe(200);
    expect(heldFor(s, DEV.id)).toBeUndefined();
    expect((await accountOf(s, DEV)).github).toEqual({ state: "not-connected", login: null, since: null, check: null, canKeep: "yes" } satisfies PersonGitHub);
    expect(s.deps.recent.list().some((one) => one.outcome.includes("could not be kept"))).toBe(true);
    expectNoneOf(everythingSaid(s, answers), valuesOf(grant));
  });

  it("takes the secret out again when its record cannot be kept, so no secret is left that nothing uses", async () => {
    const s = await scene();
    const putJsonIf = s.bucket.putJsonIf;
    s.bucket.putJsonIf = async (key, value, condition) => {
      if (key === PEOPLE_KEY) throw new Error("the bucket did not answer");
      return await putJsonIf(key, value, condition);
    };
    const { session } = await signIn(s, DEV, s.github.issue(DEV.id));
    expect(session.statusCode).toBe(200);
    expect(heldFor(s, DEV.id)).toBeUndefined();
  });

  it("keeps nothing where the install has no place for people's secrets, and still lets the person in", async () => {
    const s = await scene();
    s.deps.ui.team = teamPortWith(s.bucket, s.org, null);
    const { session } = await signIn(s, DEV, s.github.issue(DEV.id));
    expect(session.statusCode).toBe(200);
    expect((await accountOf(s, DEV)).github).toMatchObject({ state: "not-connected", canKeep: "no-place" });
  });
});

describe("renewing it", () => {
  it("renews a token close to its end before it is used, once, and keeps the new pair", async () => {
    const s = await scene();
    const grant = s.github.issue(DEV.id);
    await signIn(s, DEV, grant);
    await later(s, 8 * HOUR - 2 * 60_000);
    const acts = await actAsPerson(s.deps, DEV, SITE);
    if (!acts.ok) throw new Error(acts.why);
    expect(await acts.github.whoAmI()).toEqual({ id: DEV.id, login: DEV.login });
    expect(s.github.refreshCalls()).toBe(1);
    const kept = pairIn(heldFor(s, DEV.id))!;
    expect(kept.gen).toBe(2);
    expect(kept.accessToken).not.toBe(grant.accessToken);
    // The call used the new one; the old one is GitHub's no more.
    expect(s.github.asked.at(-1)!.auth).toBe(`Bearer ${kept.accessToken}`);
    expect(s.bucket.saved.get(grantLockKey(DEV.id))).toMatchObject({ owner: null, gen: 2 });
    expectNoneOf(everythingSaid(s), [grant.accessToken, grant.refreshToken!, kept.accessToken, kept.refreshToken!]);
  });

  it("renews after GitHub answers 401, and tries the call once more", async () => {
    const s = await scene();
    const grant = s.github.issue(DEV.id);
    await signIn(s, DEV, grant);
    s.github.live.delete(grant.accessToken);
    const acts = await actAsPerson(s.deps, DEV, SITE);
    if (!acts.ok) throw new Error(acts.why);
    expect(await acts.github.whoAmI()).toEqual({ id: DEV.id, login: DEV.login });
    expect(s.github.refreshCalls()).toBe(1);
    expect(s.github.asked.filter((one) => one.url.endsWith("/user")).map((one) => one.auth)).toEqual([`Bearer ${grant.accessToken}`, `Bearer ${pairIn(heldFor(s, DEV.id))!.accessToken}`]);
  });

  for (const lag of [0, 2]) {
    it(`renews once when two copies need it at the same moment, and both use the new pair${lag ? ", though the store's reads lag" : ""}`, async () => {
      const aws = awsShaped(lag);
      const first = await scene({ secrets: personSecrets(aws, PREFIX) });
      const grant = first.github.issue(DEV.id);
      await signIn(first, DEV, grant);
      const second = await anotherCopy(first);
      await later(first, 8 * HOUR - 60_000);
      first.github.refreshMs = 20;
      const [one, two] = await Promise.all([actAsPerson(first.deps, DEV, SITE), actAsPerson(second.deps, DEV, SITE)]);
      if (!one.ok || !two.ok) throw new Error("not connected");
      const answers = await Promise.all([one.github.whoAmI(), two.github.whoAmI()]);
      expect(answers).toEqual([
        { id: DEV.id, login: DEV.login },
        { id: DEV.id, login: DEV.login },
      ]);
      expect(first.github.refreshCalls()).toBe(1);
      const now = pairIn(aws.kept.get(githubSecretName(PREFIX, DEV.id))!.at(-1)!.text)!;
      expect(now.gen).toBe(2);
      const users = first.github.asked.filter((one) => one.url.endsWith("/user")).slice(-2);
      expect(users.map((one) => one.auth)).toEqual([`Bearer ${now.accessToken}`, `Bearer ${now.accessToken}`]);
    });
  }

  it("drops the pair when GitHub refuses the renewal, and the person is asked to sign in again", async () => {
    const s = await scene();
    const grant = s.github.issue(DEV.id);
    await signIn(s, DEV, grant);
    await later(s, 9 * HOUR);
    s.github.refuseRefresh = true;
    const acts = await actAsPerson(s.deps, DEV, SITE);
    if (!acts.ok) throw new Error(acts.why);
    const failed = await acts.github.whoAmI().catch((error: unknown) => error);
    expect(failed).toBeInstanceOf(GitHubUserError);
    expect(whyNot(failed)).toBe("sign_in_again");
    expect(heldFor(s, DEV.id)).toBeUndefined();
    expect(peopleNow(s).people[String(DEV.id)]?.actsAs).toMatchObject({ state: "sign-in-again", login: DEV.login });
    expect(await actAsPerson(s.deps, DEV, SITE)).toEqual({ ok: false, why: "sign_in_again" });
    expect((await accountOf(s, DEV)).github).toMatchObject({ state: "sign-in-again", login: DEV.login });
    expectNoneOf(everythingSaid(s, [], [failed]), valuesOf(grant));
  });

  it("does not drop a newer pair for an older one's refusal, and keeps the pair when GitHub cannot be reached", async () => {
    const s = await scene();
    await signIn(s, DEV, s.github.issue(DEV.id));
    await later(s, 9 * HOUR);
    const fetchFine = s.deps.fetchGitHubAsPerson!;
    s.deps.fetchGitHubAsPerson = async (url, init) => {
      if (url.includes("login/oauth")) throw new TypeError("fetch failed");
      return await fetchFine(url, init);
    };
    const acts = await actAsPerson(s.deps, DEV, SITE);
    if (!acts.ok) throw new Error(acts.why);
    const failed = await acts.github.whoAmI().catch((error: unknown) => error);
    expect(failed).toMatchObject({ status: 0 });
    expect(whyNot(failed)).toBeNull();
    expect(heldFor(s, DEV.id)).toBeDefined();
    expect(peopleNow(s).people[String(DEV.id)]?.actsAs?.state).toBe("connected");
  });
});

describe("when it is dropped", () => {
  it("is dropped when the person signs out, and not when an ended session is sent", async () => {
    const s = await scene();
    await signIn(s, DEV, s.github.issue(DEV.id));
    const ended = await http(httpEvent("POST", "/auth/sign-out", "", { origin: ORIGIN, authorization: `Bearer ${sessionOf(s, DEV, NOW / 1000 - 60)}` }), s.deps);
    expect(ended.statusCode).toBe(204);
    expect(heldFor(s, DEV.id)).toBeDefined();
    const out = await http(httpEvent("POST", "/auth/sign-out", "", { origin: ORIGIN, authorization: `Bearer ${sessionOf(s, DEV)}` }), s.deps);
    expect(out.statusCode).toBe(204);
    expect(out.body).toBe("");
    expect(heldFor(s, DEV.id)).toBeUndefined();
    expect(peopleNow(s).people[String(DEV.id)]?.actsAs).toBeUndefined();
  });

  it("signs out all the same when it cannot be dropped", async () => {
    const s = await scene();
    await signIn(s, DEV, s.github.issue(DEV.id));
    (s.secrets as ReturnType<typeof madeUpTokenSecrets>).remove = async () => {
      throw new Error("Secrets Manager did not answer");
    };
    const out = await http(httpEvent("POST", "/auth/sign-out", "", { origin: ORIGIN, authorization: `Bearer ${sessionOf(s, DEV)}` }), s.deps);
    expect(out.statusCode).toBe(204);
  });

  it("is dropped at once by Disconnect, and the card says so", async () => {
    const s = await scene();
    await signIn(s, DEV, s.github.issue(DEV.id));
    expect((await accountOf(s, DEV)).github).toMatchObject({ state: "connected", login: DEV.login });
    const answer = await call(s, "POST", GITHUB_DISCONNECT_PATH, DEV, {});
    expect(answer.statusCode).toBe(200);
    expect(JSON.parse(answer.body)).toEqual({ said: "Disconnected. Autopilot no longer acts as you on GitHub. Sign in again to connect it." });
    expect(heldFor(s, DEV.id)).toBeUndefined();
    expect((await accountOf(s, DEV)).github).toEqual({ state: "not-connected", login: null, since: null, check: null, canKeep: "yes" });
    expect(await actAsPerson(s.deps, DEV, SITE)).toEqual({ ok: false, why: "not_connected" });
  });

  it("is dropped once the person is no longer in the organization: by the tick, and by the next act", async () => {
    const s = await scene();
    await signIn(s, DEV, s.github.issue(DEV.id));
    await signIn(s, QA, s.github.issue(QA.id));
    s.org.members = [OWNER];
    await later(s, TIDY_EVERY_MS);
    // The next act finds it before the tick does.
    expect(await actAsPerson(s.deps, QA, SITE)).toEqual({ ok: false, why: "no_access" });
    expect(heldFor(s, QA.id)).toBeUndefined();
    expect(await tidyGrants(s.deps)).toBe("github: 1 permission dropped");
    expect(heldFor(s, DEV.id)).toBeUndefined();
    expect(peopleNow(s).people[String(DEV.id)]?.actsAs).toBeUndefined();
  });

  it("is kept when the 12-hour session ends, and dropped after 30 days without a sign-in", async () => {
    const s = await scene();
    await signIn(s, DEV, s.github.issue(DEV.id));
    await later(s, 13 * HOUR);
    expect(await tidyGrants(s.deps)).toBe("");
    const acts = await actAsPerson(s.deps, DEV, SITE);
    if (!acts.ok) throw new Error(acts.why);
    expect(await acts.github.whoAmI()).toEqual({ id: DEV.id, login: DEV.login });
    expect(heldFor(s, DEV.id)).toBeDefined();
    await later(s, IDLE_MS);
    expect(await tidyGrants(s.deps)).toBe("github: 1 permission dropped");
    expect(heldFor(s, DEV.id)).toBeUndefined();
    expect(peopleNow(s).people[String(DEV.id)]?.actsAs).toBeUndefined();
  });

  it("is tidied by a copy at most every ten minutes, with one read of the people", async () => {
    const s = await scene();
    await signIn(s, DEV, s.github.issue(DEV.id));
    await later(s, IDLE_MS + HOUR);
    const reads: string[] = [];
    const getJsonTagged = s.bucket.getJsonTagged;
    s.bucket.getJsonTagged = async (key, options) => {
      reads.push(key);
      return await getJsonTagged(key, options);
    };
    s.deps.webMemory.githubTidyAt = s.clock.now - 60_000;
    expect(await tidyGrants(s.deps)).toBe("");
    expect(reads).toEqual([]);
    s.deps.webMemory.githubTidyAt = undefined;
    expect(await tidyGrants(s.deps)).toBe("github: 1 permission dropped");
  });

  /**
   * A renewal close to its end, under way: GitHub holds its answer until `answer()`. `asking`
   * says the renewal is at GitHub (it holds the person's lease by then); `using` is the call that
   * renews, settled with its answer or its error.
   */
  async function renewalUnderWay(s: Scene) {
    await later(s, 8 * HOUR - 2 * 60_000);
    let answer!: () => void;
    const held = new Promise<void>((done) => (answer = done));
    let asking = false;
    const fetchFine = s.deps.fetchGitHubAsPerson!;
    s.deps.fetchGitHubAsPerson = async (url, init) => {
      if (url.includes("login/oauth")) {
        asking = true;
        await held;
      }
      return await fetchFine(url, init);
    };
    const acts = await actAsPerson(s.deps, DEV, SITE);
    if (!acts.ok) throw new Error(acts.why);
    const using = acts.github.whoAmI().catch((error: unknown) => error);
    for (let wait = 0; !asking && wait < 1_000; wait++) await new Promise((done) => setTimeout(done, 1));
    expect(asking).toBe(true);
    return { answer, using };
  }

  const dropBy = {
    Disconnect: async (s: Scene) => (await call(s, "POST", GITHUB_DISCONNECT_PATH, DEV, {})).statusCode,
    "signing out": async (s: Scene) =>
      (await http(httpEvent("POST", "/auth/sign-out", "", { origin: ORIGIN, authorization: `Bearer ${sessionOf(s, DEV)}` }), s.deps)).statusCode,
  };

  for (const [by, drop] of Object.entries(dropBy)) {
    for (const how of ["it gave up waiting for the lease", "the renewal's lease ran out"] as const) {
      it(`leaves nothing behind when ${by} comes while a renewal is asking GitHub, and ${how}`, async () => {
        const s = await scene();
        await signIn(s, DEV, s.github.issue(DEV.id));
        const renewal = await renewalUnderWay(s);
        // The renewal took longer than its lease: the drop takes the lease, and lets it go after.
        if (how === "the renewal's lease ran out") s.clock.now += LEASE_MS + 1_000;
        expect(await drop(s)).toBe(by === "Disconnect" ? 200 : 204);
        expect(heldFor(s, DEV.id)).toBeUndefined();
        // GitHub answers the renewal only now, with a new pair: it is not kept for a person who is no longer connected.
        renewal.answer();
        const failed = await renewal.using;
        expect(whyNot(failed)).toBe("sign_in_again");
        expect(heldFor(s, DEV.id)).toBeUndefined();
        expect(peopleNow(s).people[String(DEV.id)]?.actsAs).toBeUndefined();
        expect((await accountOf(s, DEV)).github).toMatchObject({ state: "not-connected" });
        expect(await actAsPerson(s.deps, DEV, SITE)).toEqual({ ok: false, why: "not_connected" });
      });
    }
  }

  it("leaves nothing behind when a renewal writes its pair and reads the record between the drop's two steps", async () => {
    const s = await scene();
    await signIn(s, DEV, s.github.issue(DEV.id));
    const renewal = await renewalUnderWay(s);
    // The drop takes the secret out; before it changes the record, the renewal ends: its pair
    // written, and the record read while it still says connected.
    const secrets = s.secrets as ReturnType<typeof madeUpTokenSecrets>;
    const remove = secrets.remove;
    let first = true;
    secrets.remove = async (name) => {
      const removed = await remove(name);
      if (first) {
        first = false;
        renewal.answer();
        await renewal.using;
      }
      return removed;
    };
    expect(await dropBy.Disconnect(s)).toBe(200);
    expect(await renewal.using).toEqual({ id: DEV.id, login: DEV.login });
    expect(heldFor(s, DEV.id)).toBeUndefined();
    expect(peopleNow(s).people[String(DEV.id)]?.actsAs).toBeUndefined();
  });

  it("takes a renewed pair out again when the record cannot be read after it is written: no pair is left that nothing may point at", async () => {
    const s = await scene();
    await signIn(s, DEV, s.github.issue(DEV.id));
    const renewal = await renewalUnderWay(s);
    const getJsonTagged = s.bucket.getJsonTagged;
    s.bucket.getJsonTagged = async (key, options) => {
      if (key === PEOPLE_KEY) throw new Error("the bucket did not answer");
      return await getJsonTagged(key, options);
    };
    renewal.answer();
    expect(whyNot(await renewal.using)).toBe("sign_in_again");
    expect(heldFor(s, DEV.id)).toBeUndefined();
    s.bucket.getJsonTagged = getJsonTagged;
    // The record still says connected: its next use finds no pair, and the person is asked to sign in again.
    const acts = await actAsPerson(s.deps, DEV, SITE);
    if (!acts.ok) throw new Error(acts.why);
    expect(whyNot(await acts.github.whoAmI().catch((error: unknown) => error))).toBe("sign_in_again");
    expect((await accountOf(s, DEV)).github).toMatchObject({ state: "sign-in-again" });
  });
});

describe("the one way in", () => {
  it("says why not: not connected, a repository Autopilot does not work on, or a person not let in now", async () => {
    const s = await scene();
    expect(await actAsPerson(s.deps, DEV, SITE)).toEqual({ ok: false, why: "not_connected" });
    await signIn(s, DEV, s.github.issue(DEV.id));
    expect(await actAsPerson(s.deps, DEV, { owner: "someone-else", name: "site" })).toEqual({ ok: false, why: "no_access" });
    expect(await actAsPerson(s.deps, STRANGER, SITE)).toEqual({ ok: false, why: "no_access" });
    const acts = await actAsPerson(s.deps, DEV, { owner: "ACME", name: "Site" });
    expect(acts.ok).toBe(true);
  });

  it("hands out a client, never the token: nothing a caller can read holds it", async () => {
    const s = await scene();
    const grant = s.github.issue(DEV.id);
    await signIn(s, DEV, grant);
    const acts = await actAsPerson(s.deps, DEV, SITE);
    expect(acts.ok).toBe(true);
    const seen = new WeakSet<object>();
    const walk = (value: unknown): string => {
      if (typeof value === "string") return value;
      if (typeof value !== "object" || value === null || seen.has(value)) return "";
      seen.add(value);
      return Object.values(value).map(walk).join(" ");
    };
    expectNoneOf(walk(acts), valuesOf(grant));
  });

  it("acts in the person's name: what GitHub refuses is told in fixed words, never with its body or the token", async () => {
    const s = await scene();
    const grant = s.github.issue(DEV.id);
    await signIn(s, DEV, grant);
    s.github.answer = (asked) =>
      asked.url.endsWith("/merge") ? new Response(JSON.stringify({ message: `Pull Request is not mergeable for ${asked.auth}` }), { status: 405 }) : new Response(JSON.stringify({ message: "Not Found" }), { status: 404 });
    const acts = await actAsPerson(s.deps, DEV, SITE);
    if (!acts.ok) throw new Error(acts.why);
    const failed = await acts.github.merge({ pull: 7, commit: "c".repeat(40), method: "squash" }).catch((error: unknown) => error);
    expect(failed).toMatchObject({ status: 405, reason: "it cannot merge this pull request now" });
    expect(whyNot(failed)).toBeNull();
    const hidden = await acts.github.updateBranch({ pull: 7 }).catch((error: unknown) => error);
    expect(whyNot(hidden)).toBe("no_access");
    expect(s.github.asked.find((one) => one.url.endsWith("/merge"))!.auth).toBe(`Bearer ${grant.accessToken}`);
    expectNoneOf(everythingSaid(s, [], [failed, hidden]), valuesOf(grant));
    expect(String(failed)).not.toContain("not mergeable");
  });
});

describe("Settings, Your account", () => {
  it("shows the person's own connection, and checks it with GitHub when the last check is over ten minutes old", async () => {
    const s = await scene();
    await signIn(s, DEV, s.github.issue(DEV.id));
    const asked = () => s.github.asked.filter((one) => one.url.endsWith("/user")).length;
    expect((await accountOf(s, DEV)).github).toEqual({
      state: "connected",
      login: DEV.login,
      since: new Date(NOW).toISOString(),
      check: { at: new Date(NOW).toISOString(), ok: true },
      canKeep: "yes",
    });
    expect(asked()).toBe(0);
    await later(s, CHECK_EVERY_MS + 60_000);
    const checked = (await accountOf(s, DEV)).github!;
    expect(checked).toMatchObject({ state: "connected", since: new Date(NOW).toISOString(), check: { at: new Date(s.clock.now).toISOString(), ok: true } });
    expect(asked()).toBe(1);
    // Read again at once: no second question.
    await accountOf(s, DEV);
    expect(asked()).toBe(1);
  });

  it("shows sign in again once GitHub no longer takes it, found by the check", async () => {
    const s = await scene();
    const grant = s.github.issue(DEV.id);
    await signIn(s, DEV, grant);
    await later(s, CHECK_EVERY_MS + 60_000);
    // Taken back on GitHub: neither token works any more.
    s.github.live.delete(grant.accessToken);
    s.github.refreshes.delete(grant.refreshToken!);
    const account = await call(s, "GET", "/api/settings/account", DEV);
    expect(JSON.parse(account.body).github).toMatchObject({ state: "sign-in-again", login: DEV.login });
    expect(heldFor(s, DEV.id)).toBeUndefined();
    expectNoneOf(everythingSaid(s, [account]), valuesOf(grant));
  });

  it("is each person's own: a member and an admin see only theirs, nobody drops another's, and Team says nothing of it", async () => {
    const s = await scene();
    const grant = s.github.issue(DEV.id);
    await signIn(s, DEV, grant);
    const qa = await call(s, "GET", "/api/settings/account", QA);
    expect(JSON.parse(qa.body).github).toMatchObject({ state: "not-connected", login: null });
    expect(qa.body).not.toContain(DEV.login);
    const owner = await call(s, "GET", "/api/settings/account", OWNER);
    expect(JSON.parse(owner.body).github).toMatchObject({ state: "not-connected" });
    // Disconnect is the caller's own, whoever calls it: the admin's drops the admin's, and nobody else's.
    expect((await call(s, "POST", GITHUB_DISCONNECT_PATH, OWNER, {})).statusCode).toBe(200);
    expect((await call(s, "POST", GITHUB_DISCONNECT_PATH, QA, { person: DEV.id })).statusCode).toBe(200);
    expect(heldFor(s, DEV.id)).toBeDefined();
    const team = await call(s, "GET", "/api/settings/team", OWNER);
    expect(team.statusCode).toBe(200);
    expect(team.body).not.toContain("actsAs");
    expect(team.body).not.toContain('"connected"');
    const people = await call(s, "GET", "/api/people", OWNER);
    expect(people.body).not.toContain('"connected"');
    expectNoneOf(everythingSaid(s, [qa, owner, team, people]), valuesOf(grant));
  });
});

describe("on both stores", () => {
  let dir: string;
  beforeEach(async () => {
    dir = await mkdtemp(path.join(tmpdir(), "ap-github-person-"));
  });
  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  /** Sign-in keeps it, a renewal changes it, Disconnect drops it: on the store given. */
  async function wholeLife(secrets: OwnTokenSecrets, read: (name: string) => Promise<string | null>) {
    const s = await scene({ secrets });
    const grant = s.github.issue(DEV.id);
    await signIn(s, DEV, grant);
    const name = githubSecretName(secrets.prefix, DEV.id);
    expect(pairIn((await read(name)) ?? undefined)).toMatchObject({ gen: 1, accessToken: grant.accessToken });
    await later(s, 8 * HOUR);
    const acts = await actAsPerson(s.deps, DEV, SITE);
    if (!acts.ok) throw new Error(acts.why);
    await acts.github.whoAmI();
    const renewed = pairIn((await read(name)) ?? undefined)!;
    expect(renewed.gen).toBe(2);
    expect((await call(s, "POST", GITHUB_DISCONNECT_PATH, DEV, {})).statusCode).toBe(200);
    expect(await read(name)).toBeNull();
    return { grant, renewed };
  }

  it("keeps it in Secrets Manager under the people's prefix on AWS", async () => {
    const aws = awsShaped();
    const secrets = personSecrets(aws, PREFIX);
    await wholeLife(secrets, async (name) => aws.kept.get(name)?.at(-1)?.text ?? null);
    expect([...aws.kept.keys()]).toEqual([]);
  });

  it("is dropped by Disconnect on AWS while AWS is still deleting it: the second delete finds it on its way out, and that is gone", async () => {
    const aws = awsShaped();
    aws.background = true;
    const s = await scene({ secrets: personSecrets(aws, PREFIX) });
    await signIn(s, DEV, s.github.issue(DEV.id));
    const name = githubSecretName(PREFIX, DEV.id);
    expect(aws.kept.has(name)).toBe(true);
    const answer = await call(s, "POST", GITHUB_DISCONNECT_PATH, DEV, {});
    expect(answer.statusCode).toBe(200);
    expect(aws.kept.has(name)).toBe(false);
    expect(aws.going.has(name)).toBe(true);
    expect((await accountOf(s, DEV)).github).toMatchObject({ state: "not-connected" });
  });

  it("keeps it encrypted on the volume, under the people's prefix, on a self-host install", async () => {
    const files = new FileSecrets(path.join(dir, "secrets"), Buffer.alloc(32, 7));
    const secrets = personSecrets(files, DOCKER_SECRETS.people);
    expect(githubSecretName(DOCKER_SECRETS.people, DEV.id)).toBe("autopilot/people/github/12");
    const store = new PersonSecrets(files as unknown as SecretsClient);
    // While it is kept, the file on the volume never holds it in the clear.
    const s = await scene({ secrets });
    const grant = s.github.issue(DEV.id);
    await signIn(s, DEV, grant);
    const onDisk = await Promise.all((await readdir(path.join(dir, "secrets"))).map((file) => readFile(path.join(dir, "secrets", file), "utf8")));
    expect(onDisk).toHaveLength(1);
    expectNoneOf(onDisk.join("\n"), valuesOf(grant));
    expect(pairIn((await store.read(githubSecretName(DOCKER_SECRETS.people, DEV.id))) ?? undefined)).toMatchObject({ accessToken: grant.accessToken });
    // And its whole life, on a store of its own.
    const other = new FileSecrets(path.join(dir, "other"), Buffer.alloc(32, 9));
    const otherStore = new PersonSecrets(other as unknown as SecretsClient);
    await wholeLife(personSecrets(other, DOCKER_SECRETS.people), (name) => otherStore.read(name));
  });
});

/** Deps is used here only for its type. */
export type { Deps };
