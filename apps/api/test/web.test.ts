import { TEST_ORG } from "../../../packages/core/test/repositories";
import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import {
  STATUS_ORDER,
  signAttempt,
  signHandoff,
  signRunToken,
  signSession,
  verifyAttempt,
  verifyHandoff,
  verifySession,
  type HandoffClaims,
  type HomeData,
  type PlanClaims,
  type RepoKey,
  type RunClaims,
  type RunResult,
  type SessionClaims,
  type SignInAttempt,
} from "@autopilot/core";
import type { PullState } from "@autopilot/connectors/github";
import type { BoardIssue, BoardNote } from "@autopilot/connectors/linear";
import { parseSecrets, readEnv, readWebSetting } from "../src/config";
import { handle } from "../src/handler";
import {
  HOME_TTL_MS,
  NOTES_PER_TICKET,
  PICKUP_GRACE_MS,
  buildHome,
  pullsToAsk,
  readPullLink,
} from "../src/home";
import * as say from "../src/messages";
import { ownNotesKey } from "../src/own-notes";
import { restartRunId } from "../src/restart";
import { stopAlert } from "../src/web/alerts/moments";
import { emptyWebMemory, type Deps } from "../src/ports";
import type { SelfcheckResult } from "../src/selfcheck";
import { ATTEMPT_COOKIE } from "../src/signin";
import { pushing } from "./push-support";
import { BASE, CLIENT_ID, ISSUE, NOW, RUN_KEY, http, httpEvent, noted, setup, type World } from "./world";

/**
 * The web app's side of the control function: who may come in, and what Home shows.
 */

const ORIGIN = "https://autopilot.example.test";
const NOW_SECONDS = NOW / 1000;
const ADMIN = {
  id: 4242,
  login: "octo-cat",
  name: "Octo Cat",
  avatarUrl: "https://avatars.githubusercontent.com/u/4242?v=4",
};
const WEB_ON: World["web"] = { state: "on", config: { origin: ORIGIN, adminIds: [4242] } };

/** The web app set up, and GitHub ready to say that the admin is signing in. */
const ready = (change: Partial<World> = {}) =>
  setup({ web: WEB_ON, clientSecret: "client-secret-value", person: ADMIN, ...change });

const sessionFor = (change: Partial<SessionClaims> = {}, key = RUN_KEY) =>
  signSession({ v: 1, ...ADMIN, exp: NOW_SECONDS + 3600, ...change }, key);

/** A call as the web app's script makes it: from its own origin, with its session. */
const asApp = (method: string, path: string, token?: string, origin = ORIGIN) =>
  httpEvent(method, path, "", {
    ...(origin ? { origin } : {}),
    ...(token ? { authorization: `Bearer ${token}` } : {}),
  });

/** What the web app makes before a sign-in, and keeps in its tab: 32 bytes in base64url. */
const SECRET = "tab-secret-0123456789-abcdefghijklmnopqrstu";
const hashOf = (secret: string) => createHash("sha256").update(secret).digest("base64url");
/** The hash is all it shows of the secret, until it asks for its session. */
const CHALLENGE = hashOf(SECRET);
const OTHER_KEY = "another-key-of-at-least-32-characters";

/** The web app's form, as a browser sends it: with the page it was sent from. */
const startForm = (challenge: string | null = CHALLENGE, origin: string | null = ORIGIN, host?: string) =>
  httpEvent(
    "POST",
    "/auth/start",
    challenge === null ? "" : `challenge=${challenge}`,
    {
      "content-type": "application/x-www-form-urlencoded",
      ...(origin === null ? {} : { origin }),
    },
    host,
  );

/** Where the page that answers the form takes the browser. */
const ONWARD = /<meta http-equiv="refresh" content="0;url=([^"]+)">/;

async function begin(deps: Deps, challenge = CHALLENGE) {
  const response = await http(startForm(challenge), deps);
  const location = new URL(ONWARD.exec(response.body)![1]!.replaceAll("&amp;", "&"));
  const cookie = response.cookies![0]!;
  return {
    response,
    location,
    cookie,
    /** What the browser sends back: the name and the value. */
    pair: cookie.split(";")[0]!,
    state: location.searchParams.get("state")!,
  };
}

/** GitHub sending the browser back. `pair` is the cookie the browser still holds, if any. */
const comeBack = (query: string, pair?: string) => ({
  ...httpEvent("GET", `/auth/callback?${query}`),
  ...(pair ? { cookies: [pair] } : {}),
});

const CLEARED = `${ATTEMPT_COOKIE}=; Path=/; Max-Age=0; Secure; HttpOnly; SameSite=Lax`;

const HANDOFF_PREFIX = `${ORIGIN}/#handoff=`;

/** Steps one and two: out to GitHub and back. Returns what the browser lands on the web app with. */
async function throughGitHub(deps: Deps, challenge = CHALLENGE) {
  const { pair, state } = await begin(deps, challenge);
  const back = await http(comeBack(`code=code-from-github&state=${state}`, pair), deps);
  const location = back.headers.location ?? "";
  return { back, handoff: location.startsWith(HANDOFF_PREFIX) ? location.slice(HANDOFF_PREFIX.length) : "" };
}

const handoffFor = (change: Partial<HandoffClaims> = {}, key = RUN_KEY) =>
  signHandoff({ v: 1, ...ADMIN, challenge: CHALLENGE, exp: NOW_SECONDS + 120, ...change }, key);

/** Step three, as the web app's script makes it. */
const askForSession = (deps: Deps, body: unknown, origin = ORIGIN) =>
  http(
    httpEvent("POST", "/auth/session", typeof body === "string" ? body : JSON.stringify(body), {
      ...(origin ? { origin } : {}),
      "content-type": "application/json",
    }),
    deps,
  );

describe("the web app is off until it is set up", () => {
  it("answers 'not found' on every one of its routes", async () => {
    const settings: World["web"][] = [
      { state: "off" },
      { state: "wrong", problem: "WEB_ADMIN_IDS names nobody" },
    ];
    for (const web of settings) {
      const { deps, exchanges, asked } = setup({ web, clientSecret: "client-secret-value" });
      const routes = [
        ["GET", "/auth/start"],
        ["POST", "/auth/start"],
        ["GET", "/auth/callback?code=a&state=b"],
        ["POST", "/auth/sign-out"],
        ["GET", "/api/session"],
        ["GET", "/api/home"],
        ["OPTIONS", "/api/home"],
      ] as const;
      for (const [method, path] of routes) {
        const response = await http(asApp(method, path, sessionFor()), deps);
        expect(response.statusCode).toBe(404);
        expect(response.headers["access-control-allow-origin"]).toBeUndefined();
        expect(response.cookies).toBeUndefined();
      }
      expect(exchanges).toHaveLength(0);
      expect(asked).toHaveLength(0);
    }
  });

  it("reads its two settings, and turns itself off when one is wrong", () => {
    expect(readWebSetting({})).toEqual({ state: "off" });
    expect(readWebSetting({ WEB_APP_ORIGIN: " ", WEB_ADMIN_IDS: " , " })).toEqual({ state: "off" });
    expect(
      readWebSetting({ WEB_APP_ORIGIN: "https://autopilot.example.test", WEB_ADMIN_IDS: "4242, 77" }),
    ).toEqual({
      state: "on",
      config: { origin: "https://autopilot.example.test", adminIds: [4242, 77] },
    });

    const wrong = (env: NodeJS.ProcessEnv) => {
      const setting = readWebSetting(env);
      return setting.state === "wrong" ? setting.problem : setting.state;
    };
    expect(wrong({ WEB_APP_ORIGIN: ORIGIN })).toBe("WEB_ADMIN_IDS names nobody");
    expect(wrong({ WEB_ADMIN_IDS: "4242" })).toContain("WEB_APP_ORIGIN must be");
    // An origin is a scheme and a host. Sessions are sent there, so nothing looser passes.
    for (const origin of [
      "http://autopilot.example.test",
      "https://autopilot.example.test/",
      "https://autopilot.example.test/app",
      "https://Autopilot.example.test",
      "https://user@autopilot.example.test",
      "https://autopilot.example.test#x",
      "autopilot.example.test",
      "*",
      // Not as a browser writes it. A browser's own word for the page is compared with this
      // letter for letter, so with one of these no sign-in could ever begin.
      "https://autopilot.example.test:443",
      "https://autopilot.example.test:0443",
      "https://autopilot.example.test:99999",
      "https://127.1",
    ]) {
      expect(wrong({ WEB_APP_ORIGIN: origin, WEB_ADMIN_IDS: "4242" })).toContain("WEB_APP_ORIGIN must be");
    }
    // A port of its own is part of how a browser writes it.
    expect(readWebSetting({ WEB_APP_ORIGIN: "https://autopilot.example.test:8443", WEB_ADMIN_IDS: "4242" })).toEqual({
      state: "on",
      config: { origin: "https://autopilot.example.test:8443", adminIds: [4242] },
    });
    // Accounts are named by number. A name can change hands; a number cannot.
    for (const ids of ["octo-cat", "4242,octo-cat", "0", "-1", "4242;77", "1e3"]) {
      expect(wrong({ WEB_APP_ORIGIN: ORIGIN, WEB_ADMIN_IDS: ids })).toContain("account numbers");
    }
  });

  it("never lets a wrong web setting stop the function from starting", () => {
    const env = {
      ECS_CLUSTER_ARN: "c",
      WORKER_TASK_DEFINITION: "t",
      WORKER_CONTAINER_NAME: "w",
      WORKER_SUBNET_IDS: "subnet-a",
      WORKER_SECURITY_GROUP_ID: "sg-1",
      CONTROL_SECRET_ID: "s",
      AWS_LAMBDA_FUNCTION_NAME: "f",
    };
    expect(readEnv(env, "b").web).toEqual({ state: "off" });
    expect(readEnv({ ...env, WEB_APP_ORIGIN: "nonsense", WEB_ADMIN_IDS: "x" }, "b").web.state).toBe(
      "wrong",
    );
    expect(readEnv({ ...env, WEB_APP_ORIGIN: ORIGIN, WEB_ADMIN_IDS: "4242" }, "b").web).toEqual(WEB_ON);
  });

  it("takes the client secret when it is there, and works without it", () => {
    const secret = {
      LINEAR_WEBHOOK_SECRET: "a",
      LINEAR_API_KEY: "b",
      GITHUB_APP_ID: "1",
      GITHUB_APP_PRIVATE_KEY: "pem",
      RUN_TOKEN_KEY: RUN_KEY,
    };
    expect(parseSecrets(secret).githubAppClientSecret).toBeUndefined();
    expect(parseSecrets({ ...secret, GITHUB_APP_CLIENT_SECRET: "  " }).githubAppClientSecret).toBeUndefined();
    expect(parseSecrets({ ...secret, GITHUB_APP_CLIENT_SECRET: " abc\n" }).githubAppClientSecret).toBe("abc");
  });

  it("says in the self-check whether sign-in is complete", async () => {
    const check = async (change: Partial<World>) => {
      const result = (await handle({ kind: "selfcheck" }, setup(change).deps)) as SelfcheckResult;
      return { ok: result.ok, web: result.checks.find((c) => c.name === "web app sign-in") };
    };
    // Not set up is not a fault.
    expect(await check({})).toEqual({ ok: true, web: undefined });
    expect(await check({ web: WEB_ON, clientSecret: "client-secret-value" })).toEqual({
      ok: true,
      web: { name: "web app sign-in", ok: true, detail: `for ${ORIGIN}, 1 account(s) set at install; ${TEST_ORG}'s members are not kept: no bucket` },
    });
    const noSecret = await check({ web: WEB_ON });
    expect(noSecret.ok).toBe(false);
    expect(noSecret.web?.detail).toContain("the control secret lacks GITHUB_APP_CLIENT_SECRET");
    const wrong = await check({ web: { state: "wrong", problem: "WEB_ADMIN_IDS names nobody" } });
    expect(wrong.ok).toBe(false);
    expect(wrong.web?.detail).toContain("WEB_ADMIN_IDS names nobody");
  });
});

describe("signing in", () => {
  it("sends the browser to GitHub, and remembers the attempt in a cookie only this host gets", async () => {
    const { deps, exchanges } = ready();
    const first = await begin(deps);
    // A page, and not a redirect: the browser came with a form.
    expect(first.response.statusCode).toBe(200);
    expect(first.response.headers.location).toBeUndefined();
    expect(first.response.headers["content-type"]).toBe("text/html; charset=utf-8");
    expect(first.response.headers["content-security-policy"]).toContain("default-src 'none'");
    expect(first.response.headers["referrer-policy"]).toBe("no-referrer");
    // The same address for the person to press, where a browser does not go on by itself.
    const address = ONWARD.exec(first.response.body)![1]!;
    expect(first.response.body).toContain(`<a href="${address}"`);
    // Written as markup has to be: every "&" in it as a reference.
    expect(address).toContain("&amp;state=");
    expect(address.replaceAll("&amp;", "")).not.toContain("&");
    expect(first.response.body).not.toContain("<script");
    expect(`${first.location.origin}${first.location.pathname}`).toBe(
      "https://github.com/login/oauth/authorize",
    );
    expect(Object.fromEntries(first.location.searchParams)).toEqual({
      client_id: CLIENT_ID,
      redirect_uri: `${BASE}/auth/callback`,
      state: expect.stringMatching(/^[A-Za-z0-9_-]{43}$/),
      code_challenge: expect.stringMatching(/^[A-Za-z0-9_-]{43}$/),
      code_challenge_method: "S256",
      allow_signup: "false",
      // An expiring permission with a refresh token, whatever the App's own setting.
      scope: "offline_access",
    });
    expect(first.cookie).toMatch(
      /^__Host-autopilot-signin=[A-Za-z0-9_.-]+; Path=\/; Max-Age=600; Secure; HttpOnly; SameSite=Lax$/,
    );
    expect(first.response.cookies).toHaveLength(1);
    expect(first.response.headers["cache-control"]).toBe("no-store");
    // GitHub has been told nothing about anyone yet.
    expect(exchanges).toHaveLength(0);
    // The cookie holds the web app's challenge, for step three. GitHub is not shown it.
    expect(verifyAttempt(first.pair.split("=")[1], RUN_KEY, NOW_SECONDS)).toEqual({
      state: first.state,
      verifier: expect.stringMatching(/^[A-Za-z0-9_-]{43}$/),
      challenge: CHALLENGE,
      exp: NOW_SECONDS + 600,
    });
    expect(first.location.href).not.toContain(CHALLENGE);

    // Every attempt has its own state and its own challenge.
    const second = await begin(deps);
    expect(second.state).not.toBe(first.state);
    expect(second.location.searchParams.get("code_challenge")).not.toBe(
      first.location.searchParams.get("code_challenge"),
    );
  });

  it("begins only for the web app's own page", async () => {
    const { deps, asked, secretReads } = ready();
    const refused = [
      // A link, however it is made: in a mail, on another site, typed in.
      httpEvent("GET", `/auth/start?challenge=${CHALLENGE}`),
      httpEvent("GET", `/auth/start?challenge=${CHALLENGE}`, "", { origin: ORIGIN }),
      // Another site's form. The browser says where it was sent from.
      startForm(CHALLENGE, "https://evil.example"),
      startForm(CHALLENGE, `${ORIGIN}.evil.example`),
      startForm(CHALLENGE, ORIGIN.replace("https://", "http://")),
      startForm(CHALLENGE, `${ORIGIN}/`),
      // A browser that will not say, or was told not to.
      startForm(CHALLENGE, null),
      startForm(CHALLENGE, "null"),
      startForm(CHALLENGE, ""),
      // Not a form at all.
      httpEvent("PUT", "/auth/start", `challenge=${CHALLENGE}`, { origin: ORIGIN }),
    ];
    for (const attempt of refused) {
      const response = await http(attempt, deps);
      expect(response.statusCode).toBe(403);
      expect(response.headers["content-type"]).toBe("text/html; charset=utf-8");
      expect(response.body).toContain("It has to be started from Autopilot's own page.");
      expect(response.body).not.toContain("github.com");
      expect(response.headers.location).toBeUndefined();
      // The browser is given no attempt, and one that is under way in it is left alone.
      expect(response.cookies).toBeUndefined();
    }
    expect(noted(deps)).toEqual([
      "sign-in | turned away at the start: it was not sent as the web app's form",
      "sign-in | turned away at the start: it was not sent as the web app's form",
      "sign-in | turned away at the start: another site's page sent it",
      "sign-in | turned away at the start: another site's page sent it",
      "sign-in | turned away at the start: another site's page sent it",
      "sign-in | turned away at the start: another site's page sent it",
      "sign-in | turned away at the start: the browser did not say which page sent it",
      "sign-in | turned away at the start: the browser kept back which page sent it",
      "sign-in | turned away at the start: another site's page sent it",
      "sign-in | turned away at the start: it was not sent as the web app's form",
    ]);
    // Nothing was looked up for any of them: not the secrets, not the App.
    expect(secretReads).toHaveLength(0);
    expect(asked).toHaveLength(0);
  });

  it("begins only with the web app's challenge", async () => {
    const { deps, asked } = ready();
    for (const challenge of [null, "", "short", `${CHALLENGE}x`, "!".repeat(43)]) {
      const response = await http(startForm(challenge), deps);
      expect(response.statusCode).toBe(400);
      expect(response.body).toContain("It has to be started from Autopilot's own page.");
      expect(response.body).not.toContain("github.com");
      expect(response.cookies).toBeUndefined();
    }
    // A challenge in the address is not the form's.
    const inAddress = httpEvent("POST", `/auth/start?challenge=${CHALLENGE}`, "", { origin: ORIGIN });
    expect((await http(inAddress, deps)).statusCode).toBe(400);
    expect(asked.filter((what) => what === "github app")).toHaveLength(0);
  });

  it("reads the form however Lambda hands it over", async () => {
    // As text, or in base64, which is how Lambda hands over a body it does not take for text.
    const { deps } = ready();
    const form = startForm();
    const encoded = {
      ...form,
      body: Buffer.from(form.body, "utf8").toString("base64"),
      isBase64Encoded: true,
    };
    const response = await http(encoded, deps);
    expect(response.statusCode).toBe(200);
    expect(ONWARD.exec(response.body)).not.toBeNull();
    expect(response.cookies).toHaveLength(1);
  });

  it("sends the browser back to the web app with who signed in, and with no session", async () => {
    const { deps, exchanges } = ready();
    const { location, pair, state } = await begin(deps);
    const back = await http(comeBack(`code=code-from-github&state=${state}`, pair), deps);

    expect(back.statusCode).toBe(302);
    expect(back.headers.location!.startsWith(HANDOFF_PREFIX)).toBe(true);
    const handoff = back.headers.location!.slice(HANDOFF_PREFIX.length);
    // The shape the web app accepts from the address.
    expect(handoff).toMatch(/^[A-Za-z0-9._~-]{20,2000}$/);
    // It names the person and the challenge of the tab that began, and what GitHub said of their
    // emails, as hashes (here: nothing, and the App could not read them). It is good for two minutes.
    expect(verifyHandoff(handoff, RUN_KEY, NOW_SECONDS)).toEqual({
      v: 1,
      ...ADMIN,
      challenge: CHALLENGE,
      exp: NOW_SECONDS + 120,
      emails: { verified: [], public: [], read: false },
    });
    // An address can be seen by others. What is in it opens nothing by itself.
    expect(verifySession(handoff, RUN_KEY, NOW_SECONDS)).toBeNull();
    for (const path of ["/api/session", "/api/home"]) {
      expect((await http(asApp("GET", path, handoff), deps)).statusCode).toBe(401);
    }
    expect(back.headers["cache-control"]).toBe("no-store");
    expect(back.headers["referrer-policy"]).toBe("no-referrer");
    // The browser is told to drop the attempt.
    expect(back.cookies).toEqual([CLEARED]);

    // GitHub was given the verifier whose hash it was shown at the start.
    expect(exchanges).toEqual([
      {
        clientId: CLIENT_ID,
        clientSecret: "client-secret-value",
        code: "code-from-github",
        redirectUri: `${BASE}/auth/callback`,
        codeVerifier: expect.stringMatching(/^[A-Za-z0-9_-]{43}$/),
      },
    ]);
    expect(hashOf(exchanges[0]!.codeVerifier)).toBe(location.searchParams.get("code_challenge"));
    // Nobody is signed in yet.
    expect(noted(deps).join("\n")).not.toContain("signed in");
  });

  it("gives an allowed account its session, in answer to the web app's own call", async () => {
    const { deps } = ready();
    const { handoff } = await throughGitHub(deps);
    const answer = await askForSession(deps, { handoff, secret: SECRET });

    expect(answer.statusCode).toBe(200);
    expect(answer.headers["cache-control"]).toBe("no-store");
    expect(answer.headers["access-control-allow-origin"]).toBe(ORIGIN);
    const { token, session, ...rest } = JSON.parse(answer.body);
    expect(rest).toEqual({});
    expect(session).toEqual({
      login: "octo-cat",
      name: "Octo Cat",
      avatarUrl: ADMIN.avatarUrl,
      role: "admin",
    });
    // The shape the web app keeps. Its twelve hours start now.
    expect(token).toMatch(/^[A-Za-z0-9._~-]{20,2000}$/);
    expect(verifySession(token, RUN_KEY, NOW_SECONDS)).toEqual({
      v: 1,
      ...ADMIN,
      exp: NOW_SECONDS + 12 * 60 * 60,
    });
    expect(noted(deps)).toContain("sign-in | signed in octo-cat");

    const me = await http(asApp("GET", "/api/session", token), deps);
    expect(me.statusCode).toBe(200);
    expect(JSON.parse(me.body)).toEqual(session);
  });

  it("gives the session only for the secret whose hash began the sign-in", async () => {
    const { deps, asked } = ready();
    const { handoff } = await throughGitHub(deps);
    const otherSecret = "another-tab-0123456789-abcdefghijklmnopqrst";
    expect(otherSecret).toHaveLength(SECRET.length);
    const other = await throughGitHub(deps, hashOf(otherSecret));
    const run: RunClaims = {
      v: 1,
      runId: "aaaa11112222",
      issueId: "issue-1",
      issueKey: "ENG-1",
      repo: "acme/site",
      branch: "autopilot/eng-1-x",
      exp: NOW_SECONDS + 600,
    };
    const attempt: SignInAttempt = {
      state: "s".repeat(43),
      verifier: "v".repeat(43),
      challenge: CHALLENGE,
      exp: NOW_SECONDS + 600,
    };

    const refused = [
      // Someone who saw the address, or was handed it as a link, has no secret for it.
      { handoff, secret: otherSecret },
      { handoff: other.handoff, secret: SECRET },
      { handoff, secret: "" },
      { handoff, secret: `${SECRET}x` },
      { handoff, secret: SECRET.slice(1) },
      // The hash is what everyone along the way saw. It is not the secret.
      { handoff, secret: CHALLENGE },
      // Not signed here, signed for something else, or changed.
      { handoff: handoffFor({}, OTHER_KEY), secret: SECRET },
      { handoff: sessionFor(), secret: SECRET },
      { handoff: signRunToken(run, RUN_KEY), secret: SECRET },
      { handoff: signAttempt(attempt, RUN_KEY), secret: SECRET },
      { handoff: `${handoff}!`, secret: SECRET },
      { handoff: "", secret: SECRET },
      { handoff: handoffFor({ exp: NOW_SECONDS }), secret: SECRET },
    ];
    for (const body of refused) {
      const answer = await askForSession(deps, body);
      expect(answer.statusCode).toBe(401);
      expect(JSON.parse(answer.body)).toEqual({ error: "sign in" });
      expect(answer.headers["access-control-allow-origin"]).toBe(ORIGIN);
    }
    for (const body of ["", "not json", "[]", "null", JSON.stringify({ handoff }), JSON.stringify({ secret: SECRET }), JSON.stringify({ handoff: 1, secret: 2 })]) {
      const answer = await askForSession(deps, body);
      expect(answer.statusCode).toBe(400);
      expect(JSON.parse(answer.body)).toEqual({ error: "bad request" });
    }

    // Nothing is kept of a hand-off, so the tab's own pair works until its two minutes are
    // over. After that the person signs in again.
    deps.now = () => NOW + 119_000;
    expect((await askForSession(deps, { handoff, secret: SECRET })).statusCode).toBe(200);
    expect((await askForSession(deps, { handoff, secret: SECRET })).statusCode).toBe(200);
    deps.now = () => NOW + 120_000;
    expect((await askForSession(deps, { handoff, secret: SECRET })).statusCode).toBe(401);
    // GitHub was asked about the two sign-ins, and never about any of this.
    expect(asked.filter((what) => what === "github app")).toHaveLength(1);
    expect(noted(deps).filter((line) => line.includes("signed in"))).toHaveLength(2);
  });

  it("turns away an account that is not on the list, and gives it no session", async () => {
    const { deps } = ready({ person: { id: 9, login: "stranger", name: null, avatarUrl: null } });
    const { back, handoff } = await throughGitHub(deps);
    expect(back.statusCode).toBe(302);
    expect(back.cookies).toEqual([CLEARED]);
    const answer = await askForSession(deps, { handoff, secret: SECRET });
    expect(answer.statusCode).toBe(403);
    // The web app can say which account it was. That is all it gets.
    // Without a bucket no organization's members are kept: only the accounts set at install come in.
    expect(JSON.parse(answer.body)).toEqual({ error: "no access", login: "stranger", org: TEST_ORG, why: "install-only" });
    expect(answer.headers["access-control-allow-origin"]).toBe(ORIGIN);
    expect(noted(deps)).toContain("sign-in | refused stranger: not one of the accounts set at install, and the organization's members cannot be read");
    expect(noted(deps).join("\n")).not.toContain("signed in");

    // The same name on another account is another account.
    const renamed = ready({ person: { ...ADMIN, id: 9 } });
    const again = await throughGitHub(renamed.deps);
    const refused = await askForSession(renamed.deps, { handoff: again.handoff, secret: SECRET });
    expect(refused.statusCode).toBe(403);
    expect(JSON.parse(refused.body)).toEqual({ error: "no access", login: "octo-cat", org: TEST_ORG, why: "install-only" });

    // An account taken off the list between the two steps gets nothing either.
    const { deps: later } = ready();
    const leaving = await throughGitHub(later);
    later.env = { ...later.env, web: { state: "on", config: { origin: ORIGIN, adminIds: [1] } } };
    expect((await askForSession(later, { handoff: leaving.handoff, secret: SECRET })).statusCode).toBe(403);
  });

  it("turns away an account whose name GitHub would not give anyone", async () => {
    const { deps } = ready({ person: { ...ADMIN, login: "not a login" } });
    const { back, handoff } = await throughGitHub(deps);
    expect(back.statusCode).toBe(400);
    expect(back.body).toContain("GitHub did not say who is signing in.");
    expect(handoff).toBe("");
  });

  it("finishes a sign-in only in the browser that began it, and within ten minutes", async () => {
    const { deps, exchanges } = ready();
    const mine = await begin(deps);
    const other = await begin(deps);
    const run: RunClaims = {
      v: 1,
      runId: "aaaa11112222",
      issueId: "issue-1",
      issueKey: "ENG-1",
      repo: "acme/site",
      branch: "autopilot/eng-1-x",
      exp: NOW_SECONDS + 600,
    };
    const forged = signAttempt(
      { state: mine.state, verifier: "v".repeat(43), challenge: CHALLENGE, exp: NOW_SECONDS + 600 },
      OTHER_KEY,
    );
    // Signed here, but with no challenge in it: there would be nobody to give the session to.
    const half = signAttempt(
      { state: mine.state, verifier: "v".repeat(43), exp: NOW_SECONDS + 600 } as SignInAttempt,
      RUN_KEY,
    );
    const attempts = [
      // No cookie: the link was opened somewhere else.
      comeBack(`code=abc&state=${mine.state}`),
      // The cookie of another attempt.
      comeBack(`code=abc&state=${mine.state}`, other.pair),
      comeBack(`code=abc&state=`, mine.pair),
      comeBack(`code=abc`, mine.pair),
      // A cookie nobody here signed, or one signed for something else.
      comeBack(`code=abc&state=${mine.state}`, `${ATTEMPT_COOKIE}=${forged}`),
      comeBack(`code=abc&state=${mine.state}`, `${ATTEMPT_COOKIE}=${half}`),
      comeBack(`code=abc&state=${mine.state}`, `${ATTEMPT_COOKIE}=${handoffFor()}`),
      comeBack(`code=abc&state=${mine.state}`, `${ATTEMPT_COOKIE}=${sessionFor()}`),
      comeBack(`code=abc&state=${mine.state}`, `${ATTEMPT_COOKIE}=${signRunToken(run, RUN_KEY)}`),
      comeBack(`code=abc&state=${mine.state}`, `${ATTEMPT_COOKIE}=`),
      // Even a cancel is only believed from the browser that began.
      comeBack(`error=access_denied&state=${mine.state}`),
    ];
    for (const attempt of attempts) {
      const response = await http(attempt, deps);
      expect(response.statusCode).toBe(400);
      expect(response.headers["content-type"]).toBe("text/html; charset=utf-8");
      expect(response.headers.location).toBeUndefined();
      expect(response.body).toContain("Sign-in did not complete");
      expect(response.body).not.toContain("handoff");
      // The cookie in the browser is not touched: it may be another tab's sign-in.
      expect(response.cookies).toBeUndefined();
    }
    expect(exchanges).toHaveLength(0);

    // Ten minutes later the real one is too old as well.
    deps.now = () => NOW + 10 * 60_000;
    expect((await http(comeBack(`code=abc&state=${mine.state}`, mine.pair), deps)).statusCode).toBe(400);
    expect(exchanges).toHaveLength(0);
  });

  it("leaves a later sign-in's cookie alone when an earlier one comes back first", async () => {
    const { deps } = ready();
    // Two tabs. The browser has one cookie for this host, and here the second tab's replaced
    // the first's. The first is turned away, and the second still gets its answer.
    const first = await begin(deps);
    const second = await begin(deps);
    const early = await http(comeBack(`code=abc&state=${first.state}`, second.pair), deps);
    expect(early.statusCode).toBe(400);
    expect(early.cookies).toBeUndefined();
    const late = await http(comeBack(`code=abc&state=${second.state}`, second.pair), deps);
    expect(late.statusCode).toBe(302);
    expect(late.headers.location!.startsWith(HANDOFF_PREFIX)).toBe(true);
    expect(late.cookies).toEqual([CLEARED]);
  });

  it("asks nobody outside until the browser has shown that it began the sign-in", async () => {
    // A copy of the function that has just started: it has not even asked for its client id.
    const { deps, exchanges, asked } = ready();
    const forged = signAttempt(
      { state: "s".repeat(43), verifier: "v".repeat(43), challenge: CHALLENGE, exp: NOW_SECONDS + 600 },
      OTHER_KEY,
    );
    for (const attempt of [
      comeBack(`code=abc&state=${"s".repeat(43)}`),
      comeBack(`code=abc&state=${"s".repeat(43)}`, `${ATTEMPT_COOKIE}=${forged}`),
    ]) {
      expect((await http(attempt, deps)).statusCode).toBe(400);
    }
    // Anyone can call this address as often as they like. It costs GitHub nothing.
    expect(asked).toHaveLength(0);
    expect(exchanges).toHaveLength(0);
  });

  it("shows a page of fixed words, and nothing that came with the request", async () => {
    const { deps } = ready();
    const nasty = encodeURIComponent('"><script>alert(1)</script>');
    const response = await http(comeBack(`code=${nasty}&state=${nasty}&error=${nasty}`), deps);
    expect(response.statusCode).toBe(400);
    expect(response.body).not.toContain("script");
    expect(response.body).not.toContain("alert");
    expect(response.body).toContain(`<a href="${ORIGIN}/"`);
    expect(response.headers["content-security-policy"]).toContain("default-src 'none'");
    expect(response.headers["x-content-type-options"]).toBe("nosniff");
    expect(response.headers["cache-control"]).toBe("no-store");
  });

  it("goes back to the web app when the person says no on GitHub", async () => {
    const { deps, exchanges } = ready();
    const { pair, state } = await begin(deps);
    const back = await http(comeBack(`error=access_denied&state=${state}`, pair), deps);
    expect(back.statusCode).toBe(302);
    expect(back.headers.location).toBe(`${ORIGIN}/`);
    expect(back.cookies).toEqual([CLEARED]);
    expect(exchanges).toHaveLength(0);
  });

  it("says so when GitHub does not accept the code, or sends none", async () => {
    const { deps, exchanges } = ready({ person: null });
    const { pair, state } = await begin(deps);
    const refused = await http(comeBack(`code=used-twice&state=${state}`, pair), deps);
    expect(refused.statusCode).toBe(400);
    expect(refused.body).toContain("GitHub did not accept this sign-in");
    expect(refused.cookies).toEqual([CLEARED]);
    expect(noted(deps)).toContain("sign-in | turned away: GitHub did not accept the code");

    for (const query of [`state=${state}`, `code=&state=${state}`, `code=has%20space&state=${state}`]) {
      const response = await http(comeBack(query, pair), deps);
      expect(response.statusCode).toBe(400);
      expect(response.body).toContain("GitHub sent no sign-in code");
    }
    // Only the one well-formed code was ever sent on.
    expect(exchanges.map((exchange) => exchange.code)).toEqual(["used-twice"]);
  });

  it("is not set up until the client secret is stored", async () => {
    const { deps, exchanges, asked } = ready({ clientSecret: undefined });
    const start = await http(startForm(), deps);
    expect(start.statusCode).toBe(503);
    expect(start.body).toContain("Sign-in is not set up yet.");
    expect(start.body).not.toContain("github.com");
    expect(start.cookies).toBeUndefined();
    expect((await http(comeBack("code=abc&state=xyz"), deps)).statusCode).toBe(503);
    expect(exchanges).toHaveLength(0);
    expect(asked).toHaveLength(0);
  });

  it("does not guess its own address", async () => {
    // GitHub sends people back to the address given here, so it must be the function's own.
    const { deps, asked } = ready();
    const start = await http(startForm(CHALLENGE, ORIGIN, "evil.example.com"), deps);
    expect(start.statusCode).toBe(503);
    expect(start.body).not.toContain("github.com");
    expect(start.cookies).toBeUndefined();
    expect(asked).toHaveLength(0);
  });

  it("asks the App for its client id once, however often sign-in is begun", async () => {
    const { deps, asked } = ready();
    for (let i = 0; i < 3; i++) await begin(deps);
    const { pair, state } = await begin(deps);
    await http(comeBack(`code=abc&state=${state}`, pair), deps);
    expect(asked.filter((what) => what === "github app")).toHaveLength(1);
  });

  it("keeps only a name and a picture it would show", async () => {
    const { deps } = ready({
      person: { ...ADMIN, name: "N".repeat(500), avatarUrl: "https://evil.example/pixel.png" },
    });
    const { handoff } = await throughGitHub(deps);
    const named = verifyHandoff(handoff, RUN_KEY, NOW_SECONDS)!;
    expect(named.name).toBe("N".repeat(80));
    expect(named.avatarUrl).toBeNull();
    // Short enough for an address, and for the one call that carries it.
    expect(handoff.length).toBeLessThan(2000);
    const answer = await askForSession(deps, { handoff, secret: SECRET });
    expect(JSON.parse(answer.body).session).toEqual({
      login: "octo-cat",
      name: "N".repeat(80),
      avatarUrl: null,
      role: "admin",
    });
  });

  it("shows the person a page, and the reason only to the self-check, when something is at fault", async () => {
    const { deps } = ready();
    // What a wrong client secret looks like.
    deps.identifyPerson = async () => {
      throw new Error("GitHub refused the sign-in: incorrect_client_credentials");
    };
    const { pair, state } = await begin(deps);
    const response = await http(comeBack(`code=abc&state=${state}`, pair), deps);
    expect(response.statusCode).toBe(500);
    expect(response.headers["content-type"]).toBe("text/html; charset=utf-8");
    expect(response.body).toContain("Something is wrong on Autopilot's side.");
    expect(response.body).not.toContain("incorrect_client_credentials");
    expect(response.headers.location).toBeUndefined();
    expect(noted(deps).at(-1)).toBe(
      "GET /auth/callback | failed: Error: GitHub refused the sign-in: incorrect_client_credentials",
    );

    // The same at the first step.
    const broken = ready({ secretsError: new Error("AccessDenied for arn:aws:secret") });
    const start = await http(startForm(), broken.deps);
    expect(start.statusCode).toBe(500);
    expect(start.body).toContain("Sign-in did not complete");
    expect(start.body).not.toContain("AccessDenied");
    expect(noted(broken.deps).at(-1)).toContain("POST /auth/start | failed: Error: AccessDenied");
  });
});

describe("the web app's API", () => {
  it("tells the browser that the web app, and only the web app, may call it", async () => {
    const { deps } = ready();
    const preflight = (path: string, origin: string) =>
      http(
        httpEvent("OPTIONS", path, "", {
          origin,
          "access-control-request-method": "GET",
          "access-control-request-headers": "authorization",
        }),
        deps,
      );

    const allowed = await preflight("/api/home", ORIGIN);
    expect(allowed.statusCode).toBe(204);
    expect(allowed.headers).toEqual({
      "access-control-allow-origin": ORIGIN,
      vary: "origin",
      "access-control-allow-methods": "GET",
      "access-control-allow-headers": "authorization, content-type",
      "access-control-max-age": "600",
    });
    for (const path of ["/auth/session", "/auth/sign-out"]) {
      expect((await preflight(path, ORIGIN)).headers["access-control-allow-methods"]).toBe("POST");
    }

    for (const origin of ["https://evil.example", `${ORIGIN}.evil.example`, "null", ""]) {
      const refused = await preflight("/api/home", origin);
      expect(refused.statusCode).toBe(403);
      expect(refused.headers["access-control-allow-origin"]).toBeUndefined();
    }
    expect((await preflight("/api/other", ORIGIN)).statusCode).toBe(404);
    // The two sign-in pages are visited, not called: no script is told that it may read them.
    for (const path of ["/auth/start", "/auth/callback"]) {
      const answer = await preflight(path, ORIGIN);
      expect([403, 404]).toContain(answer.statusCode);
      expect(answer.headers["access-control-allow-origin"]).toBeUndefined();
      expect(answer.headers["access-control-allow-methods"]).toBeUndefined();
    }
  });

  it("answers another site's script without letting it read the answer", async () => {
    const { deps } = ready();
    const elsewhere = await http(asApp("GET", "/api/session", sessionFor(), "https://evil.example"), deps);
    expect(elsewhere.headers["access-control-allow-origin"]).toBeUndefined();
    expect(elsewhere.headers.vary).toBe("origin");
    const mine = await http(asApp("GET", "/api/session", sessionFor()), deps);
    expect(mine.headers["access-control-allow-origin"]).toBe(ORIGIN);
    // There are no cookies here to send along, so none are ever allowed.
    expect(mine.headers["access-control-allow-credentials"]).toBeUndefined();
  });

  it("needs a session on every call", async () => {
    const { deps, asked } = ready();
    const run: RunClaims = {
      v: 1,
      runId: "aaaa11112222",
      issueId: "issue-1",
      issueKey: "ENG-1",
      repo: "acme/site",
      branch: "autopilot/eng-1-x",
      exp: NOW_SECONDS + 600,
    };
    const tokens = [
      undefined,
      "nonsense",
      sessionFor({ exp: NOW_SECONDS }),
      sessionFor({}, "another-key-of-at-least-32-characters"),
      // A worker's token is not a person's session.
      signRunToken(run, RUN_KEY),
      `${sessionFor()}x`,
      // A session has one spelling.
      `${sessionFor()}!`,
      `${sessionFor()}=`,
    ];
    for (const path of ["/api/session", "/api/home"]) {
      for (const token of tokens) {
        const response = await http(asApp("GET", path, token), deps);
        expect(response.statusCode).toBe(401);
        expect(JSON.parse(response.body)).toEqual({ error: "sign in" });
        // The web app has to be able to read the refusal.
        expect(response.headers["access-control-allow-origin"]).toBe(ORIGIN);
      }
    }
    expect(asked).toHaveLength(0);
  });

  it("shuts an account out at once when it is taken off the list", async () => {
    const { deps, asked } = ready();
    // Signed in while it was allowed. The session itself has hours left.
    const token = sessionFor({ id: 77, login: "former-admin" });
    for (const path of ["/api/session", "/api/home"]) {
      const response = await http(asApp("GET", path, token), deps);
      expect(response.statusCode).toBe(403);
      expect(JSON.parse(response.body)).toEqual({ error: "no access", login: "former-admin", org: TEST_ORG, why: "install-only" });
    }
    expect(asked).toHaveLength(0);
  });

  it("keeps no list of sessions: signing out is the web app forgetting its own", async () => {
    const { deps } = ready();
    const token = sessionFor();
    const out = await http(asApp("POST", "/auth/sign-out", token), deps);
    expect(out.statusCode).toBe(204);
    expect(out.body).toBe("");
    expect(out.headers["access-control-allow-origin"]).toBe(ORIGIN);
    // A known limit, stated here so that nobody takes it for more: the function has nowhere
    // to note that a session ended. A copy of it is good until it expires, or until its
    // account leaves the list.
    expect((await http(asApp("GET", "/api/session", token), deps)).statusCode).toBe(200);
    deps.now = () => NOW + 3600_000;
    expect((await http(asApp("GET", "/api/session", token), deps)).statusCode).toBe(401);
  });

  it("takes each route only the way it is meant to be called", async () => {
    const { deps } = ready();
    expect((await http(asApp("GET", "/auth/sign-out", sessionFor()), deps)).statusCode).toBe(405);
    expect((await http(asApp("GET", "/auth/session", sessionFor()), deps)).statusCode).toBe(405);
    expect((await http(asApp("POST", "/api/home", sessionFor()), deps)).statusCode).toBe(405);
    expect((await http(asApp("DELETE", "/api/session", sessionFor()), deps)).statusCode).toBe(405);
    expect((await http(asApp("POST", "/auth/callback"), deps)).statusCode).toBe(404);
    expect((await http(asApp("GET", "/api/nothing-here", sessionFor()), deps)).statusCode).toBe(404);
    expect((await http(asApp("GET", "/api/tickets", sessionFor()), deps)).statusCode).toBe(405);
    const big = httpEvent("GET", "/api/home", "x".repeat(6_001), {
      authorization: `Bearer ${sessionFor()}`,
    });
    expect((await http(big, deps)).statusCode).toBe(413);
    const padded = { handoff: handoffFor(), secret: SECRET, more: "x".repeat(6_000) };
    expect((await askForSession(deps, padded)).statusCode).toBe(413);
  });

  it("explains a failure inside to nobody, and still lets the web app read that it failed", async () => {
    const { deps } = ready({ secretsError: new Error("AccessDenied for arn:aws:secret") });
    const response = await http(asApp("GET", "/api/session", sessionFor()), deps);
    expect(response.statusCode).toBe(500);
    expect(response.body).toBe(JSON.stringify({ error: "internal error" }));
    expect(response.headers["access-control-allow-origin"]).toBe(ORIGIN);
    expect(noted(deps).at(-1)).toContain("GET /api/session | failed: Error: AccessDenied");

    const opening = await askForSession(deps, { handoff: handoffFor(), secret: SECRET });
    expect(opening.statusCode).toBe(500);
    expect(opening.body).toBe(JSON.stringify({ error: "internal error" }));
    expect(opening.headers["access-control-allow-origin"]).toBe(ORIGIN);
  });

  it("opens a session for another site's script no more readably than anything else", async () => {
    // The call needs both halves, and another site has neither. Even so, its script could
    // not read the answer.
    const { deps } = ready();
    const answer = await askForSession(deps, { handoff: handoffFor(), secret: SECRET }, "https://evil.example");
    expect(answer.headers["access-control-allow-origin"]).toBeUndefined();
  });
});

// --- Home ---------------------------------------------------------------------------------

const RUN = "39319cefdfcc";
const at = (minutesAgo: number) => new Date(NOW - minutesAgo * 60_000).toISOString();
const PULL = (number: number) => `https://github.com/acme/site/pull/${number}`;

let noteCount = 0;
const note = (body: string, minutesAgo: number): BoardNote => ({
  id: `note-${++noteCount}`,
  body,
  createdAt: at(minutesAgo),
});

const runClaims = (runId = RUN): RunClaims => ({
  v: 1,
  runId,
  issueId: "issue-1",
  issueKey: "ENG-1",
  repo: "acme/site",
  branch: "autopilot/eng-1-x",
  exp: NOW_SECONDS + 600,
});

/** The notes are written by the very code that writes them on a real ticket. */
const started = (minutesAgo: number, runId = RUN) =>
  note(
    say.startedComment({
      repo: "acme/site",
      branch: "autopilot/eng-1-x",
      runId,
      taskId: "d1a03248dd314679b794e2cea585524b",
    }),
    minutesAgo,
  );
const ended = (result: RunResult, minutesAgo: number, runId = RUN) =>
  note(say.resultComment(runClaims(runId), result), minutesAgo);
const opened = (number: number, minutesAgo: number, runId = RUN) =>
  ended(
    { status: "pr_opened", summary: "Changed two files.", prUrl: PULL(number), prNumber: number },
    minutesAgo,
    runId,
  );

const ticket = (
  number: number,
  title: string,
  notes: BoardNote[],
  change: Partial<BoardIssue> = {},
): BoardIssue => ({
  id: `issue-${number}`,
  identifier: `ENG-${number}`,
  title,
  url: `https://linear.app/acme/issue/ENG-${number}/some-title`,
  updatedAt: at(1),
  stateType: "started",
  notes,
  ...change,
});

const pullState = (
  number: number,
  state: PullState["state"],
  change: Partial<PullState> = {},
): PullState => ({
  number,
  url: PULL(number),
  state,
  endedAt: state === "open" ? null : at(5),
  mergedBy: state === "merged" ? "octo-cat" : null,
  ...change,
});

const pullsOf = (...pulls: PullState[]) =>
  new Map<string, PullState | null>(
    pulls.map((pull) => [`acme/site#${pull.number}`, pull]),
  );

/** Home for one ticket: its row, and the card that asks for a person, if there is one. */
function one(issue: BoardIssue, pulls = pullsOf(), live: ReadonlySet<string> | null = null) {
  const home = buildHome([issue], pulls, NOW, undefined, live);
  return { row: home.tickets[0]!, gate: home.gates[0], home };
}

// A ticket that was planned: a planning run, then one coding run for each part.
const PLAN_RUN = "aaaaaaaaaaaa";
const PART_ONE = "bbbbbbbbbbbb";
const PART_TWO = "cccccccccccc";
const BACKEND = "acme/api";
const BACKEND_PULL = (number: number) => `https://github.com/${BACKEND}/pull/${number}`;
const TASK_ID = "d1a03248dd314679b794e2cea585524b";

const planClaims = (runId = PLAN_RUN): PlanClaims => ({
  v: 1,
  kind: "plan",
  runId,
  issueId: "issue-1",
  issueKey: "ENG-1",
  exp: NOW_SECONDS + 600,
});
const planStartedBody = (runId = PLAN_RUN) =>
  say.planStartedComment({
    runId,
    taskId: TASK_ID,
    repos: [BACKEND, "acme/app", "acme/site"],
  });
const planBody = (repos: RepoKey[] = ["backend", "web"], runId = PLAN_RUN) =>
  say.planComment(
    {
      v: 1,
      issueId: "issue-1",
      runId,
      plan: {
        summary: "What the ticket needs.",
        parts: repos.map((repo) => ({ repo, task: `Change the ${repo} code.` })),
        outside: [],
      },
    },
    RUN_KEY,
  );
const partStartedBody = (part: number, of: number, runId: string) =>
  say.startedComment({
    repo: "acme/site",
    branch: "autopilot/eng-1-x",
    runId,
    taskId: TASK_ID,
    part: { part, of },
  });

const planStarted = (minutesAgo: number) => note(planStartedBody(), minutesAgo);
const plannedIn = (minutesAgo: number, repos?: RepoKey[]) => note(planBody(repos), minutesAgo);
const partStarted = (part: number, of: number, minutesAgo: number, runId: string) =>
  note(partStartedBody(part, of, runId), minutesAgo);
const backendOpened = (number: number, minutesAgo: number, runId = PART_ONE) =>
  note(
    say.resultComment(
      { ...runClaims(runId), repo: BACKEND },
      { status: "pr_opened", summary: "Added the route.", prUrl: BACKEND_PULL(number), prNumber: number },
    ),
    minutesAgo,
  );

/** A plan of two parts, backend then web, that ran to its end: pull requests #31 and #48. */
const bothParts = () => [
  planStarted(40),
  plannedIn(35),
  partStarted(1, 2, 34, PART_ONE),
  backendOpened(31, 25),
  partStarted(2, 2, 24, PART_TWO),
  opened(48, 10, PART_TWO),
];
const backendPull = (state: PullState["state"], change: Partial<PullState> = {}): PullState => ({
  ...pullState(31, state, change),
  url: BACKEND_PULL(31),
});
/** GitHub's answers for the two. Undefined leaves one out, null says GitHub does not have it. */
const planPulls = (backend?: PullState | null, web?: PullState | null) => {
  const answers = new Map<string, PullState | null>();
  if (backend !== undefined) answers.set(`${BACKEND}#31`, backend);
  if (web !== undefined) answers.set("acme/site#48", web);
  return answers;
};

describe("reading back Autopilot's own notes", () => {
  const task = { lastStatus: "STOPPED", stopCode: "TaskFailedToStart", stoppedReason: "no image" };

  it("knows every comment Autopilot writes", () => {
    const written: [string, say.NoteKind, string][] = [
      [started(0).body, "started", "started"],
      [say.noRepoComment(RUN), "no_repo", "did not start"],
      [say.notInstalledComment(RUN, "acme/site"), "not_installed", "did not start"],
      [say.busyComment(RUN, 2, 2), "busy", "did not start"],
      [say.busyComment(RUN, 1, 1), "busy", "did not start"],
      [say.alreadyRunningComment(RUN), "already_running", "did not start"],
      [say.branchExistsComment(RUN, "autopilot/eng-1-x"), "branch_exists", "did not start"],
      [say.lateComment(RUN, 7), "late", "did not start"],
      [say.couldNotStartComment(RUN, "ECS answered 400"), "could_not_start", "did not start"],
      [say.workerDidNotStartComment(RUN, task), "worker_not_started", "ended"],
      [say.workerWentQuietComment(RUN, task), "worker_quiet", "ended"],
      [say.pullOverComment(RUN, { url: "https://github.com/acme/site/pull/7", state: "merged", by: "mona" }), "pull_over", "ended"],
      [say.pullOverComment(RUN, { url: "https://github.com/acme/site/pull/7", state: "closed", by: null }), "pull_over", "ended"],
      [say.pullOverComment(RUN, { url: "https://github.com/acme/site/pull/7", state: null, by: null }), "pull_over", "ended"],
      [opened(48, 0).body, "pr_opened", "ended"],
      [ended({ status: "no_changes", summary: "Nothing to do." }, 0).body, "no_changes", "ended"],
      [ended({ status: "blocked", summary: "Protected path." }, 0).body, "blocked", "ended"],
      [ended({ status: "timed_out", summary: "Too slow.", logTail: "..." }, 0).body, "timed_out", "ended"],
      [ended({ status: "failed", summary: "Broke.", logTail: "trace" }, 0).body, "failed", "ended"],
      // A ticket that is planned.
      [planStartedBody(RUN), "plan_started", "started"],
      [planBody(["backend", "web"], RUN), "planned", "ended"],
      [planBody(["mobile"], RUN), "planned", "ended"],
      [say.resultComment(planClaims(RUN), { status: "blocked", summary: "Unclear." }), "no_plan", "ended"],
      [say.resultComment(planClaims(RUN), { status: "failed", summary: "Broke." }), "failed", "ended"],
      [partStartedBody(2, 3, RUN), "part_started", "started"],
      // The same note, written late: without the task's id.
      [
        say.startedComment({ repo: BACKEND, branch: "autopilot/eng-1-x", runId: RUN, part: { part: 1, of: 2 } }),
        "part_started",
        "started",
      ],
      [say.planWaitingComment(RUN), "plan_waiting", "did not start"],
      [say.labelGoneComment(RUN), "did_not_start", "did not start"],
      [
        say.forPart(say.busyComment(RUN, 2, 2), { part: 2, of: 3, repo: BACKEND }),
        "busy",
        "did not start",
      ],
      [
        say.resultComment(
          runClaims(),
          { status: "pr_opened", summary: "x", prUrl: PULL(48) },
          [],
          say.restOfPlanLine({ part: 1, of: 2 }, true),
        ),
        "pr_opened",
        "ended",
      ],
    ];
    for (const [body, kind, state] of written) {
      expect(say.readNote(body)).toMatchObject({ runId: RUN, kind, state });
      // Every one of them is found by the marker Home asks Linear for.
      expect(body.startsWith(say.NOTE_MARKER)).toBe(true);
    }
    expect(say.readNote(opened(48, 0).body)?.prUrl).toBe(PULL(48));
    expect(say.readNote(say.branchExistsComment(RUN, "autopilot/eng-1-x"))?.headline).toBe(
      "did not start: the branch autopilot/eng-1-x already exists, with an open pull request Autopilot cannot add to.",
    );
    // Linear may hand a comment back with other line endings.
    expect(say.readNote(started(0).body.replace(/\n/g, "\r\n"))?.kind).toBe("started");
    expect(say.readNote(planBody().replace(/\n/g, "\r\n"))?.kind).toBe("planned");
  });

  it("says a run that pushed nothing ended, not stopped, and still reads the comments that said stopped", () => {
    const blocked = say.resultComment(runClaims(), { status: "blocked", summary: "The Write tool was denied." });
    expect(blocked.split("\n")[0]).toBe("**Autopilot** ended without pushing anything. It needs your input.");
    expect(blocked).not.toMatch(/stopped/i);
    expect(say.readNote(blocked)).toMatchObject({ runId: RUN, kind: "blocked", state: "ended" });
    // Written before the words changed: tickets keep these.
    const before = blocked.replace(
      "**Autopilot** ended without pushing anything. It needs your input.",
      "**Autopilot** stopped before pushing anything.",
    );
    expect(say.readNote(before)).toMatchObject({ runId: RUN, kind: "blocked", state: "ended" });
    // A stop that cut the run short still says so.
    const cut = say.resultComment(runClaims(), { status: "blocked", summary: "x", stopped: true });
    expect(cut.split("\n")[0]).toBe("**Autopilot** stopped this run before it finished. Its worker was told to stop.");
    expect(say.readNote(cut)).toMatchObject({ kind: "stopped" });
  });

  it("says Autopilot was stopped or upgraded, not AWS, of a run a self-hosted install stopped", () => {
    const cut = say.resultComment(runClaims(), { status: "failed", summary: "Told to stop.", stopped: true }, [], undefined, "install");
    expect(cut.split("\n")[0]).toBe("**Autopilot**'s worker was stopped before it finished, when Autopilot was stopped or upgraded.");
    expect(say.readNote(cut)).toMatchObject({ kind: "interrupted", state: "ended", by: "install" });
    // AWS's stop reads as it always has.
    expect(say.readNote(say.resultComment(runClaims(), { status: "failed", summary: "x", stopped: true }, [], undefined, true))).not.toHaveProperty("by");
    const { gate, home } = one(ticket(1, "Fix the header", [started(10), note(cut, 5)]));
    expect(gate?.detail).toBe("Autopilot was stopped or upgraded before the run finished.");
    expect(home.activity.map((event) => event.text)).toContain("Autopilot was stopped or upgraded before the run on ENG-1 finished");
    expect(JSON.stringify(home)).not.toContain("AWS");
    expect(stopAlert("ENG-1", cut)).toMatchObject({ body: "Autopilot was stopped or upgraded before the run finished. Open the ticket to see why and try again." });
  });

  it("reads a plan's repositories and a part's place from the first line", () => {
    expect(say.readNote(planBody(["backend", "mobile", "web"]))?.repos).toEqual(["backend", "mobile", "web"]);
    expect(say.readNote(planBody(["web"]))?.repos).toEqual(["web"]);
    expect(say.readNote(partStartedBody(2, 3, PART_TWO))).toMatchObject({ part: 2, of: 3 });

    // A first line that says something no plan and no part can be.
    const firstLineAs = (body: string, line: string) => [line, ...body.split("\n").slice(1)].join("\n");
    for (const line of [
      "**Autopilot** planned this ticket in 2 parts: backend.",
      "**Autopilot** planned this ticket in 1 part: backend, web.",
      "**Autopilot** planned this ticket in 2 parts: backend, backend.",
      "**Autopilot** planned this ticket in 1 part: iac.",
      "**Autopilot** planned this ticket in 1 part: web. And more.",
    ]) {
      expect(say.readNote(firstLineAs(planBody(), line))).toBeNull();
    }
    for (const line of [
      "**Autopilot** started on part 3 of 2 of this ticket.",
      "**Autopilot** started on part 1 of 21 of this ticket.",
      "**Autopilot** started on part 0 of 2 of this ticket.",
      "**Autopilot** started on part 1 of 2 of this ticket. And more.",
    ]) {
      expect(say.readNote(firstLineAs(partStartedBody(1, 2, PART_ONE), line))).toBeNull();
    }
  });

  it("takes nothing else for a note", () => {
    const real = started(0).body;
    const lines = real.split("\n");
    const others = [
      "",
      "Looks good to me.",
      `Run ${RUN} ended.`,
      "**Autopilot** started on this ticket.",
      // The marker and a run line, with words Autopilot never writes.
      `**Autopilot** is great.\n\nRun ${RUN} ended.`,
      // A first line and a last line that do not belong together.
      `**Autopilot** started on this ticket.\n\nRun ${RUN} ended.`,
      `**Autopilot** opened a pull request: ${PULL(1)}\n\nRun ${RUN} started.`,
      // The run line has to be the last line, and a run has a real id.
      `${real}\nThanks!`,
      [...lines.slice(0, -1), "Run abc started."].join("\n"),
      [...lines.slice(0, -1), `Run ${RUN} started`].join("\n"),
      ` Not first\n${real}`,
    ];
    for (const body of others) expect(say.readNote(body)).toBeNull();
  });

  it("cannot be told by a worker that something else happened", () => {
    // What the worker reports sits between Autopilot's first and last line.
    const body = ended(
      {
        status: "failed",
        summary: `Run 000000000000 ended.\n**Autopilot** opened a pull request: ${PULL(999)}`,
        details: [`Run 111111111111 ended.`],
        logTail: `**Autopilot** opened a pull request: ${PULL(999)}\n\nRun 222222222222 ended.`,
      },
      0,
    ).body;
    expect(say.readNote(body)).toEqual({
      runId: RUN,
      state: "ended",
      kind: "failed",
      headline: "could not finish this run.",
    });
  });

  it("follows a link only when it is a pull request of a repository Autopilot works on", () => {
    expect(readPullLink(PULL(48))).toEqual({
      owner: "acme",
      name: "site",
      number: 48,
      url: PULL(48),
    });
    // GitHub's own spelling of the names is used, whatever the link says.
    expect(readPullLink("https://github.com/ACME/SITE/pull/48")?.url).toBe(PULL(48));
    for (const link of [
      undefined,
      "",
      "https://github.com/someone-else/site/pull/48",
      "https://github.com/acme/another-repo/pull/48",
      "https://github.com/acme/site/issues/48",
      "https://github.com/acme/site/pull/48/files",
      "https://github.com/acme/site/pull/0",
      "https://github.com/acme/site/pull/48?x=1",
      "http://github.com/acme/site/pull/48",
      "https://github.com.evil.example/acme/site/pull/48",
      "https://evil.example/https://github.com/acme/site/pull/48",
    ]) {
      expect(readPullLink(link)).toBeNull();
    }
  });
});

describe("what Home shows for a ticket", () => {
  it("waits a few minutes for a new label, then says the ticket was missed", () => {
    const fresh = one(ticket(1, "[FE-web] New", [], { updatedAt: at(1) }));
    expect(fresh.row).toMatchObject({ status: "queued", actor: "person", updatedAt: at(1), pull: null });
    expect(fresh.gate).toBeUndefined();

    const justInside = new Date(NOW - PICKUP_GRACE_MS + 1).toISOString();
    expect(one(ticket(1, "[FE-web] New", [], { updatedAt: justInside })).row.status).toBe("queued");

    const missed = one(ticket(1, "[FE-web] New", [], { updatedAt: at(6) }));
    expect(missed.row.status).toBe("blocked");
    expect(missed.gate).toEqual({
      id: "ENG-1:none",
      kind: "blocked",
      ticketKey: "ENG-1",
      ticketTitle: "New",
      ticketUrl: "https://linear.app/acme/issue/ENG-1/some-title",
      repo: "web",
      parts: [{ repo: "web", pull: null }],
      detail:
        "Autopilot has not started on this ticket.",
      action: { label: "Open ticket", href: "https://linear.app/acme/issue/ENG-1/some-title" },
      waitingSince: at(6),
    });
  });

  it("shows the agent at work while its worker runs, however long that is", () => {
    const working = one(ticket(1, "[BE] Add index", [started(10)]));
    expect(working.row).toMatchObject({ status: "agent_working", actor: "agent", updatedAt: at(10) });
    expect(working.gate).toBeUndefined();

    // Runs have no time limit: a day in, a run whose worker ECS has running is still at work.
    expect(one(ticket(1, "[BE] Add index", [started(24 * 60)]), pullsOf(), new Set([RUN])).row.status).toBe(
      "agent_working",
    );
    // When nobody can tell, ECS not asked or not answering, no run is called over.
    expect(one(ticket(1, "[BE] Add index", [started(24 * 60)])).row.status).toBe("agent_working");
    // A run just started may not be listed by ECS yet.
    expect(one(ticket(1, "[BE] Add index", [started(4)]), pullsOf(), new Set()).row.status).toBe("agent_working");

    // ECS answered, and has no task of the run's that is starting or running: its worker went
    // without a word.
    const gone = one(ticket(1, "[BE] Add index", [started(6)]), pullsOf(), new Set(["dddddddddddd"]));
    expect(gone.row.status).toBe("failed");
    expect(gone.gate).toMatchObject({
      id: `ENG-1:${RUN}`,
      kind: "blocked",
      detail: "The run never reported a result.",
      action: { label: "Open ticket" },
      waitingSince: at(6),
    });
    expect(one(ticket(1, "[BE] Add index", [planStarted(66)]), pullsOf(), new Set()).row.status).toBe("failed");
  });

  it("asks for a review while the pull request is open", () => {
    const { row, gate } = one(
      ticket(1, "[FE-web] Replace placeholders", [started(8), opened(48, 4)]),
      pullsOf(pullState(48, "open")),
    );
    expect(row).toEqual({
      key: "ENG-1",
      title: "Replace placeholders",
      url: "https://linear.app/acme/issue/ENG-1/some-title",
      repo: "web",
      status: "needs_you",
      updatedAt: at(4),
      actor: "agent",
      pull: { repo: "acme/site", number: 48, url: PULL(48), state: "open" },
      // A ticket whose title names its repository is done in that one.
      parts: [
        {
          repo: "web",
          pull: { repo: "acme/site", number: 48, url: PULL(48), state: "open" },
        },
      ],
    });
    expect(gate).toEqual({
      id: `ENG-1:${RUN}`,
      kind: "ready_to_merge",
      ticketKey: "ENG-1",
      ticketTitle: "Replace placeholders",
      ticketUrl: "https://linear.app/acme/issue/ENG-1/some-title",
      repo: "web",
      parts: row.parts,
      detail: "Pull request #48 in site is open.",
      action: { label: "Review pull request", href: PULL(48) },
      waitingSince: at(4),
    });
  });

  it("follows the pull request to its end", () => {
    const notes = [started(30), opened(48, 20)];
    const merged = one(ticket(1, "[FE-web] X", notes), pullsOf(pullState(48, "merged")));
    expect(merged.row).toMatchObject({ status: "merged", actor: "person", updatedAt: at(5) });
    expect(merged.row.pull?.state).toBe("merged");
    expect(merged.gate).toBeUndefined();

    const closed = one(ticket(1, "[FE-web] X", notes), pullsOf(pullState(48, "closed")));
    expect(closed.row).toMatchObject({ status: "cancelled", actor: "person", updatedAt: at(5) });
    expect(closed.gate).toBeUndefined();

    // GitHub has no such pull request any more.
    const gone = one(ticket(1, "[FE-web] X", notes), new Map([["acme/site#48", null]]));
    expect(gone.row).toMatchObject({ status: "blocked", pull: null });
    expect(gone.gate?.detail).toBe("Autopilot opened a pull request, but GitHub no longer has it.");
  });

  it("puts a run that ended without a pull request in front of a person, with the reason", () => {
    const task = { lastStatus: "STOPPED", stopCode: "TaskFailedToStart" };
    const cases: [BoardNote, string, string][] = [
      [ended({ status: "no_changes", summary: "x" }, 3), "blocked", "The run finished without changing any files."],
      [ended({ status: "blocked", summary: "x" }, 3), "blocked", "The run ended without pushing anything. It needs your input."],
      [ended({ status: "timed_out", summary: "x" }, 3), "failed", "The run stopped at its time limit. Nothing was pushed."],
      [ended({ status: "failed", summary: "x" }, 3), "failed", "The run could not finish."],
      // Claude's work was kept: saved to the branch, or its session.
      [
        ended({ status: "timed_out", summary: "x", saved: "6".repeat(40) }, 3),
        "failed",
        "The run stopped at its time limit. Claude's work so far is kept: trying again carries on from there.",
      ],
      [
        note(say.resultComment(runClaims(RUN), { status: "failed", summary: "x" }, [], undefined, false, true), 3),
        "failed",
        "The run could not finish. Claude's work so far is kept: trying again carries on from there.",
      ],
      [note(say.workerDidNotStartComment(RUN, task), 3), "failed", "The worker task did not start."],
      [note(say.workerWentQuietComment(RUN, task), 3), "failed", "The worker stopped without reporting a result."],
      [note(say.couldNotStartComment(RUN, "ECS answered 400"), 3), "failed", "Autopilot could not start."],
    ];
    for (const [last, status, reason] of cases) {
      const { row, gate } = one(ticket(1, "[FE-RN] Fix tab bar", [started(9), last]));
      expect(row).toMatchObject({ status, repo: "mobile", actor: "agent", updatedAt: at(3) });
      expect(gate).toMatchObject({
        kind: "blocked",
        detail: reason,
        action: { label: "Open ticket", href: row.url },
        waitingSince: at(3),
      });
    }
  });

  it("repeats a refusal in Autopilot's own words", () => {
    const refused = one(
      ticket(7, "Replace manifest", [note(say.noRepoComment(RUN), 2)]),
    );
    expect(refused.row).toMatchObject({ status: "blocked", repo: null, title: "Replace manifest" });
    expect(refused.gate?.detail).toBe(
      "Did not start: the title does not say which repository this is for.",
    );
    const taken = one(
      ticket(7, "[BE] X", [note(say.branchExistsComment(RUN, "autopilot/eng-7-x"), 2)]),
    );
    expect(taken.gate?.detail).toBe("Did not start: the branch autopilot/eng-7-x already exists, with an open pull request Autopilot cannot add to.");
  });

  it("goes by the run, not by a second request that was turned down", () => {
    const working = one(
      ticket(1, "[BE] X", [started(10), note(say.alreadyRunningComment("aaaaaaaaaaaa"), 2)]),
    );
    expect(working.row).toMatchObject({ status: "agent_working", updatedAt: at(10) });
    expect(working.gate).toBeUndefined();
    // Both still happened.
    expect(working.home.activity.map((event) => event.text)).toEqual([
      "Did not start a second run on ENG-1",
      "Started on ENG-1",
    ]);
  });

  it("starts over when the label is added again", () => {
    const second = "bbbbbbbbbbbb";
    const retried = one(
      ticket(1, "[BE] X", [started(90), ended({ status: "failed", summary: "x" }, 80), started(2, second)]),
    );
    expect(retried.row.status).toBe("agent_working");
    expect(retried.gate).toBeUndefined();

    // And the second run's pull request is the one that counts.
    const again = one(
      ticket(1, "[BE] X", [started(90), opened(48, 80), started(9, second), opened(52, 3, second)]),
      pullsOf(pullState(48, "closed"), pullState(52, "open")),
    );
    expect(again.row).toMatchObject({ status: "needs_you" });
    expect(again.row.pull?.number).toBe(52);
    expect(again.gate?.id).toBe(`ENG-1:${second}`);
  });

  it("asks nobody about a ticket that Linear shows as cancelled or a duplicate, nor done with nothing open", () => {
    const notes = [started(30), opened(48, 20)];
    for (const stateType of ["canceled", "duplicate"]) {
      const open = one(
        ticket(1, "[FE-web] X", notes, { stateType, updatedAt: at(7) }),
        pullsOf(pullState(48, "open")),
      );
      expect(open.row, stateType).toMatchObject({ status: "cancelled", actor: "person", updatedAt: at(7) });
      expect(open.gate, stateType).toBeUndefined();
    }
    for (const stateType of ["completed", "canceled", "duplicate"]) {
      // Done with nothing merged is done, as Linear has it: nobody cancelled it.
      const closed = stateType === "completed" ? "done" : "cancelled";
      const failed = one(
        ticket(1, "[FE-web] X", [started(30), ended({ status: "failed", summary: "x" }, 20)], { stateType }),
      );
      expect(failed.row.status).toBe(closed);
      expect(failed.gate).toBeUndefined();

      const untouched = one(ticket(1, "[FE-web] X", [], { stateType, updatedAt: at(600) }));
      expect(untouched.row.status).toBe(closed);
      expect(untouched.gate).toBeUndefined();
    }
    // Done with its pull request still open: it still waits on the merge. Linear marks a ticket
    // done when a pull request of it merges, and that need not have been this one.
    const open = one(
      ticket(1, "[FE-web] X", notes, { stateType: "completed", updatedAt: at(7) }),
      pullsOf(pullState(48, "open")),
    );
    expect(open.row).toMatchObject({ status: "needs_you", repo: "web" });
    expect(open.gate).toMatchObject({ kind: "ready_to_merge", detail: "Pull request #48 in site is open." });
    // Merged stays merged: that is how a ticket normally gets done.
    const merged = one(
      ticket(1, "[FE-web] X", notes, { stateType: "completed" }),
      pullsOf(pullState(48, "merged")),
    );
    expect(merged.row.status).toBe("merged");
  });

  it("orders by time, although Linear and GitHub write a time differently", () => {
    // Half a second apart, in the same second. As text, the later one would sort first.
    const linearTime = "2026-12-04T19:00:01.500Z";
    const githubTime = "2026-12-04T19:00:01Z";
    const afterBoth = Date.parse("2026-12-04T19:30:00Z");
    const opening = { ...opened(48, 0), createdAt: linearTime };
    const home = buildHome(
      [
        ticket(1, "[FE-web] Merged first", [opening], { stateType: "completed" }),
        ticket(2, "[FE-web] Failed after", [
          { ...ended({ status: "failed", summary: "x" }, 0), createdAt: linearTime },
        ]),
      ],
      pullsOf(pullState(48, "merged", { endedAt: githubTime })),
      afterBoth,
    );
    expect(home.tickets.map((row) => row.key)).toEqual(["ENG-2", "ENG-1"]);
    expect(home.activity.map((event) => event.text)).toEqual([
      "Opened a pull request for ENG-1",
      "Could not finish ENG-2",
      "Merged the pull request for ENG-1",
    ]);
    // Each is about one of Autopilot's tickets: the web app opens the ticket's page.
    expect(home.activity.map((event) => event.ticketKey)).toEqual(["ENG-1", "ENG-2", "ENG-1"]);
  });

  it("leaves out a ticket whose address is not Linear's", () => {
    const home = buildHome(
      [
        ticket(1, "[BE] X", [started(1)], { url: "javascript:alert(1)" }),
        ticket(2, "[BE] Y", [started(1)], { url: "https://linear.app.evil.example/x" }),
        ticket(3, "[BE] Z", [started(1)]),
      ],
      pullsOf(),
      NOW,
    );
    expect(home.tickets.map((row) => row.key)).toEqual(["ENG-3"]);
    expect(home.activity.map((event) => event.url)).toEqual([
      "https://linear.app/acme/issue/ENG-3/some-title",
    ]);
  });
});

describe("what Home shows for a ticket that was planned", () => {
  const TITLE = "Phone invites for teams";

  it("shows the agent at work while the ticket is being planned", () => {
    const planning = one(ticket(1, TITLE, [planStarted(3)]));
    expect(planning.row).toMatchObject({
      status: "agent_working",
      actor: "agent",
      title: TITLE,
      repo: null,
      pull: null,
    });
    expect(planning.gate).toBeUndefined();

    const noPlan = one(
      ticket(1, TITLE, [
        planStarted(9),
        note(say.resultComment(planClaims(), { status: "blocked", summary: "Unclear." }), 3),
      ]),
    );
    expect(noPlan.row).toMatchObject({ status: "blocked", repo: null });
    expect(noPlan.gate?.detail).toBe(
      "Autopilot could not pick the repository for this ticket.",
    );
  });

  it("keeps showing the agent at work from the plan to its last part", () => {
    const justPlanned = one(ticket(1, TITLE, [planStarted(9), plannedIn(1)]));
    expect(justPlanned.row).toMatchObject({ status: "agent_working", repo: "backend", updatedAt: at(1) });
    expect(justPlanned.gate).toBeUndefined();

    const firstPart = [planStarted(40), plannedIn(35), partStarted(1, 2, 34, PART_ONE)];
    expect(one(ticket(1, TITLE, firstPart)).row).toMatchObject({ status: "agent_working", repo: "backend" });

    // Part 1 has its pull request and part 2 is about to start: nobody is asked for anything yet.
    const between = one(ticket(1, TITLE, [...firstPart, backendOpened(31, 1)]), planPulls(backendPull("open")));
    expect(between.row).toMatchObject({ status: "agent_working", repo: "backend", updatedAt: at(1) });
    expect(between.gate).toBeUndefined();

    const secondPart = one(
      ticket(1, TITLE, [...firstPart, backendOpened(31, 3), partStarted(2, 2, 2, PART_TWO)]),
      planPulls(backendPull("open")),
    );
    expect(secondPart.row).toMatchObject({ status: "agent_working", repo: "web", updatedAt: at(2) });
    expect(secondPart.gate).toBeUndefined();
  });

  it("says so when the next part never started", () => {
    const first = one(ticket(1, TITLE, [planStarted(20), plannedIn(10)]));
    expect(first.row.status).toBe("blocked");
    expect(first.gate).toMatchObject({
      kind: "blocked",
      detail:
        "Part 1 of 2 of the plan did not start.",
      action: { label: "Open ticket" },
    });

    const second = one(
      ticket(1, TITLE, [planStarted(40), plannedIn(35), partStarted(1, 2, 34, PART_ONE), backendOpened(31, 10)]),
      planPulls(backendPull("open")),
    );
    expect(second.row.status).toBe("blocked");
    expect(second.gate?.detail).toBe(
      "Part 2 of 2 of the plan did not start.",
    );

    // A part that was refused says why in its own words.
    const refused = one(
      ticket(1, TITLE, [
        planStarted(40),
        plannedIn(35),
        note(say.forPart(say.busyComment(PART_ONE, 2, 2), { part: 1, of: 2, repo: BACKEND }), 34),
      ]),
    );
    expect(refused.row.status).toBe("blocked");
    expect(refused.gate?.detail).toBe("Did not start: 2 runs are in progress and the limit is 2.");
  });

  it("asks for the first pull request that is still open, in the plan's order", () => {
    const both = one(ticket(1, TITLE, bothParts()), planPulls(backendPull("open"), pullState(48, "open")));
    expect(both.row).toMatchObject({ status: "needs_you", actor: "agent", repo: "backend", updatedAt: at(10) });
    expect(both.row.pull).toEqual({ repo: BACKEND, number: 31, url: BACKEND_PULL(31), state: "open" });
    // Every part with its pull request, in the order they are to be merged.
    const parts = [
      { repo: "backend", pull: { repo: BACKEND, number: 31, url: BACKEND_PULL(31), state: "open" } },
      {
        repo: "web",
        pull: { repo: "acme/site", number: 48, url: PULL(48), state: "open" },
      },
    ];
    expect(both.row.parts).toEqual(parts);
    expect(both.gate).toEqual({
      id: `ENG-1:${PART_TWO}`,
      kind: "ready_to_merge",
      ticketKey: "ENG-1",
      ticketTitle: TITLE,
      ticketUrl: "https://linear.app/acme/issue/ENG-1/some-title",
      repo: "backend",
      parts,
      detail:
        "Pull request #31 in api is open: 1 of 2 for this ticket. Merge them in this order.",
      action: { label: "Review pull request", href: BACKEND_PULL(31) },
      waitingSince: at(10),
    });

    // The first is merged: now the second is the one to look at.
    const second = one(ticket(1, TITLE, bothParts()), planPulls(backendPull("merged"), pullState(48, "open")));
    expect(second.row).toMatchObject({ status: "needs_you", repo: "web" });
    expect(second.row.pull).toMatchObject({ number: 48, state: "open" });
    expect(second.row.parts?.map((part) => [part.repo, part.pull?.state])).toEqual([
      ["backend", "merged"],
      ["web", "open"],
    ]);
    // The card says which part is left.
    expect(second.gate).toMatchObject({ repo: "web", detail: "web part still to merge", action: { href: PULL(48) } });

    // Merged out of order, the one that is left is still asked for.
    const outOfOrder = one(ticket(1, TITLE, bothParts()), planPulls(backendPull("open"), pullState(48, "merged")));
    expect(outOfOrder.gate?.action.href).toBe(BACKEND_PULL(31));
    expect(outOfOrder.gate?.detail).toBe("backend part still to merge");
    expect(pullsToAsk([ticket(1, TITLE, bothParts())]).map((ask) => ask.url)).toEqual([
      BACKEND_PULL(31),
      PULL(48),
    ]);
  });

  it("lists a plan's parts from the moment it is planned, each with its pull request once it has one", () => {
    const partsOf = (notes: BoardNote[], pulls = planPulls()) =>
      one(ticket(1, TITLE, notes), pulls).row.parts?.map((part) => [part.repo, part.pull?.number ?? null]);

    // Before the plan nobody knows which repositories, and a ticket being planned has none.
    expect(partsOf([])).toEqual([]);
    expect(partsOf([planStarted(40)])).toEqual([]);
    expect(partsOf([planStarted(40), plannedIn(35)])).toEqual([
      ["backend", null],
      ["web", null],
    ]);
    // Part 1 has its pull request, and part 2 is at work.
    const halfway = bothParts().slice(0, 5);
    expect(partsOf(halfway, planPulls(backendPull("merged")))).toEqual([
      ["backend", 31],
      ["web", null],
    ]);
    // A part that had nothing to change has no pull request, and neither has one GitHub lost.
    const nothing = [
      planStarted(40),
      plannedIn(35),
      partStarted(1, 2, 34, PART_ONE),
      ended({ status: "no_changes", summary: "Nothing to do." }, 25, PART_ONE),
      partStarted(2, 2, 24, PART_TWO),
      opened(48, 10, PART_TWO),
    ];
    expect(partsOf(nothing, planPulls(undefined, pullState(48, "open")))).toEqual([
      ["backend", null],
      ["web", 48],
    ]);
    expect(partsOf(bothParts(), planPulls(null, pullState(48, "open")))).toEqual([
      ["backend", null],
      ["web", 48],
    ]);
  });

  it("is merged once every pull request is, and says so when one was merged and one thrown away", () => {
    const merged = one(
      ticket(1, TITLE, bothParts()),
      planPulls(backendPull("merged", { endedAt: at(8) }), pullState(48, "merged", { endedAt: at(2) })),
    );
    expect(merged.row).toMatchObject({ status: "merged", actor: "person", repo: "web", updatedAt: at(2) });
    expect(merged.row.pull).toMatchObject({ number: 48, state: "merged" });
    expect(merged.gate).toBeUndefined();
    expect(merged.home.activity.filter((event) => event.text === "Merged the pull request for ENG-1")).toHaveLength(2);

    // One merged and one closed: part of the ticket is in and part of it was thrown away.
    const mixed = planPulls(backendPull("merged", { endedAt: at(8) }), pullState(48, "closed", { endedAt: at(2) }));
    const oneClosed = one(ticket(1, TITLE, bothParts()), mixed);
    expect(oneClosed.row).toMatchObject({ status: "blocked", actor: "person", updatedAt: at(2) });
    expect(oneClosed.gate).toMatchObject({
      kind: "blocked",
      detail:
        "1 of this ticket's 2 pull requests is merged, and one was closed without merging. Try again to plan what is left.",
      action: { label: "Open ticket", href: "https://linear.app/acme/issue/ENG-1/some-title" },
    });
    expect(oneClosed.row.parts?.map((part) => part.pull?.state)).toEqual(["merged", "closed"]);
    // Done in Linear with nothing left open: it is merged, and waits for nobody.
    const done = one(ticket(1, TITLE, bothParts(), { stateType: "completed", updatedAt: at(1) }), mixed);
    expect(done.row).toMatchObject({ status: "merged", actor: "person", updatedAt: at(1) });
    expect(done.gate).toBeUndefined();
    // The row is then about the pull request that was merged, not the one closed after it.
    expect(done.row.repo).toBe("backend");
    expect(done.row.pull).toMatchObject({ number: 31, state: "merged" });
    // Not while a part is still open: Linear marks a ticket Done when its first pull request
    // merges, and the rest still waits on a person, with a card that says which part is left.
    const doneEarly = one(
      ticket(1, TITLE, bothParts(), { stateType: "completed", updatedAt: at(1) }),
      planPulls(backendPull("merged", { endedAt: at(8) }), pullState(48, "open")),
    );
    expect(doneEarly.row).toMatchObject({ status: "needs_you", repo: "web" });
    expect(doneEarly.row.pull).toMatchObject({ number: 48, state: "open" });
    expect(doneEarly.gate).toMatchObject({
      kind: "ready_to_merge",
      repo: "web",
      detail: "web part still to merge",
      action: { label: "Review pull request", href: PULL(48) },
    });
    // A duplicate waits for nobody, as a cancelled ticket does.
    const duplicate = one(
      ticket(1, TITLE, bothParts(), { stateType: "duplicate", updatedAt: at(1) }),
      planPulls(backendPull("merged", { endedAt: at(8) }), pullState(48, "open")),
    );
    expect(duplicate.row).toMatchObject({ status: "cancelled" });
    expect(duplicate.gate).toBeUndefined();
    const dropped = one(ticket(1, TITLE, bothParts(), { stateType: "canceled", updatedAt: at(1) }), mixed);
    expect(dropped.row).toMatchObject({ status: "cancelled" });

    const closed = one(
      ticket(1, TITLE, bothParts()),
      planPulls(backendPull("closed", { endedAt: at(8) }), pullState(48, "closed", { endedAt: at(2) })),
    );
    expect(closed.row).toMatchObject({ status: "cancelled", actor: "person", updatedAt: at(2) });
    expect(closed.gate).toBeUndefined();

    // GitHub no longer has one of them.
    const gone = one(ticket(1, TITLE, bothParts()), planPulls(backendPull("open"), null));
    expect(gone.row.status).toBe("blocked");
    expect(gone.gate?.detail).toBe("Autopilot opened a pull request, but GitHub no longer has it.");
    // The row and the card are about the one that is gone, whichever part it is.
    expect(gone.row).toMatchObject({ repo: "web", pull: null });
    expect(gone.gate?.repo).toBe("web");
    const firstGone = one(ticket(1, TITLE, bothParts()), planPulls(null, pullState(48, "open")));
    expect(firstGone.row).toMatchObject({ status: "blocked", repo: "backend", pull: null });
    expect(firstGone.gate?.repo).toBe("backend");
    expect(firstGone.row.parts).toEqual([
      { repo: "backend", pull: null },
      { repo: "web", pull: expect.objectContaining({ number: 48, state: "open" }) },
    ]);
  });

  it("names the part when a part's run did not end in a pull request", () => {
    const failed = one(
      ticket(1, TITLE, [
        ...bothParts().slice(0, 5),
        ended({ status: "failed", summary: "The build broke." }, 10, PART_TWO),
      ]),
      planPulls(backendPull("open")),
    );
    expect(failed.row).toMatchObject({ status: "failed", repo: "web", updatedAt: at(10) });
    expect(failed.gate).toMatchObject({
      kind: "blocked",
      detail:
        "The run could not finish. That was part 2 of 2 of the plan.",
      action: { label: "Open ticket" },
    });

    // A plan of one part reads like a run without a plan.
    const single = one(
      ticket(1, TITLE, [
        planStarted(20),
        plannedIn(15, ["web"]),
        partStarted(1, 1, 14, PART_ONE),
        ended({ status: "no_changes", summary: "Nothing." }, 5, PART_ONE),
      ]),
    );
    expect(single.row).toMatchObject({ status: "blocked", repo: "web" });
    expect(single.gate?.detail).toBe(
      "The run finished without changing any files.",
    );
  });

  it("counts a last part that had nothing to change as done", () => {
    const { row, gate } = one(
      ticket(1, TITLE, [
        ...bothParts().slice(0, 5),
        ended({ status: "no_changes", summary: "The form is there already." }, 10, PART_TWO),
      ]),
      planPulls(backendPull("open")),
    );
    expect(row).toMatchObject({ status: "needs_you", repo: "backend" });
    expect(gate).toMatchObject({
      kind: "ready_to_merge",
      detail: "Pull request #31 in api is open.",
      action: { href: BACKEND_PULL(31) },
    });
  });

  it("follows a part that was tried a second time", () => {
    const again = "dddddddddddd";
    const { row, gate } = one(
      ticket(1, TITLE, [
        planStarted(80),
        plannedIn(75),
        partStarted(1, 2, 74, PART_ONE),
        backendOpened(31, 65),
        partStarted(2, 2, 64, PART_TWO),
        ended({ status: "failed", summary: "The build broke." }, 50, PART_TWO),
        partStarted(2, 2, 20, again),
        opened(48, 10, again),
      ]),
      planPulls(backendPull("merged"), pullState(48, "open")),
    );
    expect(row).toMatchObject({ status: "needs_you", repo: "web" });
    expect(gate).toMatchObject({ id: `ENG-1:${again}`, action: { href: PULL(48) } });
  });

  it("keeps showing the pull requests after a second request was refused", () => {
    const { row, gate } = one(
      ticket(1, TITLE, [...bothParts(), note(say.planWaitingComment("dddddddddddd"), 1)]),
      planPulls(backendPull("open"), pullState(48, "open")),
    );
    expect(row).toMatchObject({ status: "needs_you", updatedAt: at(10) });
    expect(gate).toMatchObject({ id: `ENG-1:${PART_TWO}`, action: { href: BACKEND_PULL(31) } });
  });

  it("keeps a run ended when a note that it started turns up after its result", () => {
    // Two requests can write about one run, and their notes can land the wrong way round.
    const late = [started(10), opened(48, 5), started(1)];
    const { row, home } = one(ticket(1, "[FE-web] A title", late), pullsOf(pullState(48, "open")));
    expect(row).toMatchObject({ status: "needs_you", pull: { number: 48 } });
    expect(home.activity.map((event) => event.text)).toEqual([
      "Opened a pull request for ENG-1",
      "Started on ENG-1",
    ]);

    // The same for a part of a plan.
    const part = [...bothParts(), partStarted(2, 2, 1, PART_TWO)];
    const planned = one(ticket(1, TITLE, part), planPulls(backendPull("open"), pullState(48, "open")));
    expect(planned.row).toMatchObject({ status: "needs_you" });
    expect(planned.home.activity[0]!.text).toBe("Opened a pull request for ENG-1");
  });

  it("takes the worker's own result over a note that its task was found stopped", () => {
    const task = { lastStatus: "STOPPED" };
    const quiet = (minutesAgo: number) => note(say.workerWentQuietComment(RUN, task), minutesAgo);
    // Whoever looked at the task looked a moment early. The result came all the same.
    for (const notes of [
      [started(10), quiet(8), opened(48, 5)],
      [started(10), opened(48, 8), quiet(5)],
    ]) {
      const { row, home } = one(ticket(1, "[FE-web] A title", notes), pullsOf(pullState(48, "open")));
      expect(row).toMatchObject({ status: "needs_you", pull: { number: 48 } });
      expect(home.activity.map((event) => event.text)).toEqual([
        "Opened a pull request for ENG-1",
        "Started on ENG-1",
      ]);
    }
    // With no result, the note is what the ticket has.
    const silent = one(ticket(1, "[FE-web] A title", [started(10), quiet(8)]));
    expect(silent.row.status).toBe("failed");
  });

  it("starts afresh when the ticket is planned again, or pinned to one repository", () => {
    const secondPlan = note(planStartedBody("dddddddddddd"), 1);
    const again = one(ticket(1, TITLE, [...bothParts(), secondPlan]), planPulls(backendPull("closed"), pullState(48, "closed")));
    expect(again.row).toMatchObject({ status: "agent_working", repo: null, pull: null });
    expect(pullsToAsk([ticket(1, TITLE, [...bothParts(), secondPlan])])).toEqual([]);

    const pinned = one(ticket(1, `[BE] ${TITLE}`, [...bothParts(), started(1)]));
    expect(pinned.row).toMatchObject({ status: "agent_working", repo: "backend", title: TITLE, pull: null });
  });

  it("tells the plan's story in the activity list", () => {
    const { home } = one(ticket(1, TITLE, bothParts()), planPulls(backendPull("open"), pullState(48, "open")));
    expect(home.activity.map((event) => [event.text, event.url])).toEqual([
      ["Opened a pull request for ENG-1", PULL(48)],
      ["Started on part 2 of 2 of ENG-1", "https://linear.app/acme/issue/ENG-1/some-title"],
      ["Opened a pull request for ENG-1", BACKEND_PULL(31)],
      ["Started on part 1 of 2 of ENG-1", "https://linear.app/acme/issue/ENG-1/some-title"],
      ["Picked 2 repositories for ENG-1: backend, web", "https://linear.app/acme/issue/ENG-1/some-title"],
      ["Finding which repository ENG-1 needs", "https://linear.app/acme/issue/ENG-1/some-title"],
    ]);
    const single = one(ticket(1, TITLE, [planStarted(9), plannedIn(1, ["mobile"])]));
    expect(single.home.activity[0]!.text).toBe("Picked 1 repository for ENG-1: mobile");
    expect(single.row.repo).toBe("mobile");
  });
});

describe("Home as a whole", () => {
  const board = () => [
    // Merged an hour ago.
    ticket(611, "[FE-web] Replace placeholders", [started(95, "aaaaaaaaaaaa"), opened(48, 90, "aaaaaaaaaaaa")], {
      stateType: "completed",
    }),
    // Waiting for a review since 40 minutes.
    ticket(612, "[BE] Add readiness tests", [started(50, "bbbbbbbbbbbb"), opened(7, 40, "bbbbbbbbbbbb")]),
    // At work.
    ticket(613, "[FE-RN] Add preview tests", [started(3, "cccccccccccc")]),
    // Failed two hours ago: the oldest wait.
    ticket(614, "[BE] Fix flaky test", [
      started(130, "dddddddddddd"),
      ended({ status: "failed", summary: "x" }, 120, "dddddddddddd"),
    ]),
    // Just labelled.
    ticket(615, "[FE-web] Tidy footer", [], { updatedAt: at(0) }),
  ];
  const pulls = () =>
    pullsOf(
      pullState(48, "merged", { endedAt: at(60) }),
      pullState(7, "open", { url: "https://github.com/acme/api/pull/7" }),
    );

  it("counts every state, lists what waits oldest first, and shows the latest ten events", () => {
    // ENG-612 is a backend ticket: its note has to name a backend pull request.
    const tickets = board();
    tickets[1]!.notes[1] = note(
      say.resultComment(
        { ...runClaims("bbbbbbbbbbbb"), repo: "acme/api" },
        {
          status: "pr_opened",
          summary: "Added tests.",
          prUrl: "https://github.com/acme/api/pull/7",
          prNumber: 7,
        },
      ),
      40,
    );
    const answers = new Map<string, PullState | null>([
      ["acme/site#48", pullState(48, "merged", { endedAt: at(60) })],
      [
        "acme/api#7",
        pullState(7, "open", { url: "https://github.com/acme/api/pull/7" }),
      ],
    ]);
    const home = buildHome(tickets, answers, NOW);

    expect(home.running).toBe(true);
    expect(home.generatedAt).toBe(new Date(NOW).toISOString());
    expect(home.pipeline.map((segment) => segment.status)).toEqual([...STATUS_ORDER]);
    expect(Object.fromEntries(home.pipeline.map((s) => [s.status, s.count]))).toEqual({
      queued: 1,
      agent_working: 1,
      needs_you: 1,
      failed: 1,
      blocked: 0,
      merged: 1,
      done: 0,
      cancelled: 0,
    });
    // Most recently changed first.
    expect(home.tickets.map((row) => `${row.key} ${row.status}`)).toEqual([
      "ENG-615 queued",
      "ENG-613 agent_working",
      "ENG-612 needs_you",
      "ENG-611 merged",
      "ENG-614 failed",
    ]);
    expect(home.gates.map((gate) => `${gate.ticketKey} ${gate.kind}`)).toEqual([
      "ENG-614 blocked",
      "ENG-612 ready_to_merge",
    ]);
    expect(home.gates[1]!.action.href).toBe("https://github.com/acme/api/pull/7");
    expect(home.gates[1]!.detail).toBe("Pull request #7 in api is open.");

    expect(home.activity.map((event) => `${event.actor}: ${event.text}`)).toEqual([
      "agent: Started on ENG-613",
      "agent: Opened a pull request for ENG-612",
      "agent: Started on ENG-612",
      "person: Merged the pull request for ENG-611",
      "agent: Opened a pull request for ENG-611",
      "agent: Started on ENG-611",
      "agent: Could not finish ENG-614",
      "agent: Started on ENG-614",
    ]);
    const mergedEvent = home.activity[3]!;
    expect(mergedEvent).toMatchObject({ who: "octo-cat", url: PULL(48), at: at(60) });
    expect(home.activity[1]!.url).toBe("https://github.com/acme/api/pull/7");
    // Every address Home hands out is one the web app will make a link of.
    const links = [
      ...home.tickets.flatMap((row) => [row.url, row.pull?.url]),
      ...home.gates.flatMap((gate) => [gate.ticketUrl, gate.action.href]),
      ...home.activity.map((event) => event.url),
    ].filter((link): link is string => typeof link === "string");
    for (const link of links) expect(link).toMatch(/^https:\/\/(linear\.app|github\.com)\//);

    const many = Array.from({ length: 12 }, (_, i) => ticket(700 + i, "[BE] X", [started(i + 1)]));
    const busy = buildHome(many, pullsOf(), NOW);
    expect(busy.activity).toHaveLength(10);
    expect(busy.activity[0]!.text).toBe("Started on ENG-700");
  });

  it("answers a signed-in person, asking Linear once and GitHub only about open questions", async () => {
    const { deps, asked, tokens, world } = ready({
      board: board(),
      pulls: { 48: pullState(48, "merged", { endedAt: at(60) }) },
    });
    // In this world every pull request is site's.
    world.board[1] = ticket(612, "[FE-web] Add readiness tests", [
      started(50, "bbbbbbbbbbbb"),
      opened(7, 40, "bbbbbbbbbbbb"),
    ]);
    world.pulls[7] = pullState(7, "open");

    const response = await http(asApp("GET", "/api/home", sessionFor()), deps);
    expect(response.statusCode).toBe(200);
    expect(response.headers["access-control-allow-origin"]).toBe(ORIGIN);
    expect(response.headers["cache-control"]).toBe("no-store");
    const home = JSON.parse(response.body) as HomeData;
    // Autopilot's own tickets as before. The rest of Home is tested on its own.
    const expected = buildHome(
      world.board,
      pullsOf(pullState(48, "merged", { endedAt: at(60) }), pullState(7, "open")),
      NOW,
    );
    // ENG-612 waits on one pull request GitHub cannot be asked about here: its state is not known.
    const unknown = expected.gates.find((gate) => gate.ticketKey === "ENG-612")!;
    expected.cards[unknown.id] = { ...expected.cards[unknown.id]!, line: "Checks and review not known just now" };
    expect(home).toMatchObject(expected);
    expect(home.gates.map((gate) => gate.ticketKey)).toEqual(["ENG-614", "ENG-612"]);

    // Two questions to Linear, at once: the labelled tickets, and all open ones.
    expect(asked.filter((what) => what.startsWith("linear"))).toEqual([
      "linear board ENG autopilot",
      "linear open ENG",
    ]);
    expect(asked.filter((what) => what.startsWith("github pull")).sort()).toEqual([
      "github pull site#48 with token-pulls",
      "github pull site#7 with token-pulls",
    ]);
    // Read-only tokens, one of each kind for each repository: both pull requests share one.
    expect(tokens.map((token) => `${token.access} ${String(token.repo)}`).sort()).toEqual([
      "pulls api",
      "pulls app",
      "pulls site",
      "read api",
      "read app",
      "read site",
    ]);

    // A second look within a few seconds asks nobody.
    const before = asked.length;
    await http(asApp("GET", "/api/home", sessionFor()), deps);
    expect(asked).toHaveLength(before);

    // Later it asks again: Linear, and GitHub only about the pull request that is still open.
    // The counts, the merges and the repositories' files are older than a minute only later.
    deps.now = () => NOW + HOME_TTL_MS;
    await http(asApp("GET", "/api/home", sessionFor()), deps);
    expect(asked.slice(before)).toEqual([
      "linear board ENG autopilot",
      "linear open ENG",
      "github pull site#7 with token-pulls",
    ]);
    expect(tokens).toHaveLength(6);

    // A token is replaced before GitHub expires it. (Here every new one expires at once too.)
    const pullTokens = () =>
      tokens.filter((token) => token.repo === "site" && token.access === "pulls").length;
    expect(pullTokens()).toBe(1);
    deps.now = () => Date.parse("2030-01-01T00:00:00Z") - 4 * 60_000;
    await http(asApp("GET", "/api/home", sessionFor({ exp: 2_000_000_000 })), deps);
    expect(pullTokens()).toBeGreaterThan(1);
  });

  it("names the service that could not be asked, and tries again next time", async () => {
    const linearDown = ready({ boardError: new Error("Linear answered 502: Bad Gateway") });
    const first = await http(asApp("GET", "/api/home", sessionFor()), linearDown.deps);
    expect(first.statusCode).toBe(502);
    expect(JSON.parse(first.body)).toEqual({ error: "upstream", connector: "Linear" });
    expect(first.headers["access-control-allow-origin"]).toBe(ORIGIN);
    expect(noted(linearDown.deps).at(-1)).toBe(
      "GET /api/home | Linear failed: Error: Linear answered 502: Bad Gateway",
    );
    // Nothing of a failure is kept.
    linearDown.world.boardError = undefined;
    expect((await http(asApp("GET", "/api/home", sessionFor()), linearDown.deps)).statusCode).toBe(200);

    const open = [ticket(1, "[FE-web] X", [started(9), opened(48, 3)])];
    const githubDown = ready({ board: open, pullError: new Error("GitHub answered 500: oops") });
    const second = await http(asApp("GET", "/api/home", sessionFor()), githubDown.deps);
    expect(second.statusCode).toBe(502);
    expect(JSON.parse(second.body)).toEqual({ error: "upstream", connector: "GitHub" });

    const notInstalled = ready({ board: open, installationId: null });
    const third = await http(asApp("GET", "/api/home", sessionFor()), notInstalled.deps);
    expect(JSON.parse(third.body)).toEqual({ error: "upstream", connector: "GitHub" });
    expect(noted(notInstalled.deps).at(-1)).toContain("The GitHub App is not installed on site");
  });

  it("reads all of a ticket's notes when the board brought only the newest", async () => {
    // A plan of two parts whose second part was tried sixteen times. The plan and the
    // first part's pull request are older than the thirty notes the board brings along.
    const tries = Array.from({ length: 15 }, (_, index) => {
      const runId = (0xd00000000000 + index).toString(16);
      const minutesAgo = 800 - index * 20;
      return [
        partStarted(2, 2, minutesAgo, runId),
        ended({ status: "failed", summary: "The build broke." }, minutesAgo - 5, runId),
      ];
    }).flat();
    const all = [
      planStarted(900),
      plannedIn(890),
      partStarted(1, 2, 880, PART_ONE),
      backendOpened(31, 870),
      ...tries,
      partStarted(2, 2, 30, PART_TWO),
      opened(48, 20, PART_TWO),
    ];
    expect(all).toHaveLength(36);
    const newest = all.slice(-NOTES_PER_TICKET);
    const { deps, asked } = ready({
      board: [
        ticket(1, "Phone invites for teams", newest),
        // A ticket with fewer notes is not asked about again.
        ticket(2, "[FE-web] Add readiness tests", [started(50, "eeeeeeeeeeee")]),
      ],
      allNotes: { "issue-1": all },
      pulls: { 31: { ...pullState(31, "open"), url: BACKEND_PULL(31) }, 48: pullState(48, "open") },
    });

    // With the newest thirty alone, the ticket looks like one run with one pull request.
    expect(one(ticket(1, "Phone invites for teams", newest), planPulls(undefined, pullState(48, "open"))).gate?.detail).toBe(
      "Pull request #48 in site is open.",
    );

    const home = JSON.parse((await http(asApp("GET", "/api/home", sessionFor()), deps)).body) as HomeData;
    // Every note comes from Autopilot's own record: Linear is not asked for them again.
    expect(asked.filter((what) => what.startsWith("linear"))).toEqual(["linear board ENG autopilot", "linear open ENG"]);
    // With all of them, the pull request to merge first is the backend's.
    const row = home.tickets.find((entry) => entry.key === "ENG-1")!;
    expect(row).toMatchObject({ status: "needs_you", repo: "backend" });
    expect(home.gates.find((gate) => gate.ticketKey === "ENG-1")).toMatchObject({
      kind: "ready_to_merge",
      detail:
        "Pull request #31 in api is open: 1 of 2 for this ticket. Merge them in this order.",
      action: { href: BACKEND_PULL(31) },
    });
  });

  it("says on the ticket that a run's task stopped without a word, and starts the run again", async () => {
    const quiet = "aaaabbbbcccc";
    const { deps, comments, jobs, asked } = ready({
      board: [ticket(1, "[FE-web] Show the total", [started(40, quiet)])],
      recentTasks: [
        {
          taskId: "d1a03248dd314679b794e2cea585524b",
          startedBy: "autopilot/eng-1",
          lastStatus: "STOPPED",
          stopCode: "EssentialContainerExited",
          exitCode: 137,
          runId: quiet,
        },
      ],
    });
    const response = await http(asApp("GET", "/api/home", sessionFor()), deps);
    expect(response.statusCode).toBe(200);
    expect(comments).toHaveLength(1);
    expect(say.readNote(comments[0]!)).toMatchObject({ kind: "worker_quiet", state: "ended", runId: quiet });
    expect(comments[0]!.split("\n")).toContain(`It has most likely pushed nothing. ${say.STARTS_AGAIN}`);
    // The new run calls back where Home's request came in.
    expect(jobs).toEqual([expect.objectContaining({ kind: "start", deliveryId: `restart-${quiet}`, baseUrl: BASE })]);
    // Home reads the ticket's notes again, to show how it stands now: from Autopilot's own record, not Linear.
    expect(asked).not.toContain("linear notes issue-1");
    expect(deps.ownNotes && (await deps.ownNotes.read("issue-1")).map((note) => say.readNote(note.body)?.kind)).toEqual(["started", "worker_quiet"]);

    // Built again: the ticket has its note, and nothing is said or started twice.
    deps.webMemory.home = undefined;
    expect((await http(asApp("GET", "/api/home", sessionFor()), deps)).statusCode).toBe(200);
    expect(comments).toHaveLength(1);
    expect(jobs).toHaveLength(1);
  });

  it("leaves a run whose task is still going, or that ECS no longer remembers", async () => {
    const old = note(
      say.startedComment({ repo: "acme/site", branch: "autopilot/eng-2-x", runId: "ddddeeeeffff", taskId: "e".repeat(32) }),
      900,
    );
    const { deps, comments, jobs } = ready({
      board: [ticket(1, "[FE-web] Show the total", [started(40, "aaaabbbbcccc")]), ticket(2, "[FE-web] Old run", [old])],
      recentTasks: [{ taskId: "d1a03248dd314679b794e2cea585524b", lastStatus: "RUNNING", runId: "aaaabbbbcccc" }],
    });
    expect((await http(asApp("GET", "/api/home", sessionFor()), deps)).statusCode).toBe(200);
    expect(comments).toHaveLength(0);
    expect(jobs).toHaveLength(0);
  });

  describe("the one-minute tick", () => {
    const LOST = "aaaabbbbcccc";
    const lostTask = (change: Record<string, unknown> = {}) => ({
      taskId: "d1a03248dd314679b794e2cea585524b",
      startedBy: "autopilot/eng-1",
      lastStatus: "STOPPED",
      stopCode: "EssentialContainerExited",
      exitCode: 137,
      runId: LOST,
      // Where the launch told the run to call back.
      controlUrl: BASE,
      ...change,
    });
    const tick = (deps: Deps) => handle({ autopilot: "tick" }, deps);

    it("starts a run whose worker was lost again, with nobody looking at Autopilot", async () => {
      const { deps, world, comments, jobs, asked } = ready({
        board: [ticket(1, "[FE-web] Show the total", [started(40, LOST)])],
        recentTasks: [lostTask()],
      });
      // This copy of the function has served no request: it does not know its own address.
      expect(deps.webMemory.callbackBase).toBeUndefined();
      expect(await tick(deps)).toEqual({ outcome: "tick: ENG-1 said stopped" });
      expect(comments).toHaveLength(1);
      expect(say.readNote(comments[0]!)).toMatchObject({ kind: "worker_quiet", state: "ended", runId: LOST });
      expect(comments[0]!.split("\n")).toContain(`It has most likely pushed nothing. ${say.STARTS_AGAIN}`);
      // The new run calls back where the lost one was told to.
      expect(jobs).toEqual([expect.objectContaining({ kind: "start", deliveryId: `restart-${LOST}`, baseUrl: BASE })]);

      // The next minute the ticket shows the ending, and the start job's note of the new run: the task is done with.
      world.board[0]!.notes.push(note(comments[0]!, 0));
      world.board[0]!.notes.push(note(say.startedComment({ repo: "acme/site", branch: "autopilot/eng-1-x", runId: restartRunId(LOST, "issue-1") }), 0));
      expect(await tick(deps)).toEqual({ outcome: "tick" });
      // After that, ECS alone is asked.
      const read = asked.filter((what) => what.startsWith("linear board")).length;
      expect(read).toBe(2);
      expect(await tick(deps)).toEqual({ outcome: "tick" });
      expect(asked.filter((what) => what.startsWith("linear board"))).toHaveLength(read);
      expect(comments).toHaveLength(1);
      expect(jobs).toHaveLength(1);
    });

    it("asks only ECS while no task has stopped, or its run has its ending", async () => {
      const done = note(say.resultComment(runClaims(LOST), { status: "no_changes", summary: "Nothing to change." }), 30);
      const { deps, comments, jobs, asked } = ready({
        board: [ticket(1, "[FE-web] Show the total", [started(40, LOST), done])],
        recentTasks: [{ taskId: "e".repeat(32), lastStatus: "RUNNING", runId: "ddddeeeeffff" }],
      });
      expect(await tick(deps)).toEqual({ outcome: "tick" });
      expect(asked.filter((what) => what.startsWith("linear"))).toEqual([]);

      // A run that ended with its result: its stopped task is looked at once.
      deps.launcher.recentTasks = async () => [lostTask({ stopCode: "EssentialContainerExited", exitCode: 0 })];
      expect(await tick(deps)).toEqual({ outcome: "tick" });
      expect(await tick(deps)).toEqual({ outcome: "tick" });
      expect(asked.filter((what) => what.startsWith("linear board"))).toHaveLength(1);
      expect(comments).toHaveLength(0);
      expect(jobs).toHaveLength(0);
    });

    it("starts a lost run again whose ticket is older than the latest Home shows", async () => {
      const { deps, world, comments, jobs } = ready({
        // Forty newer tickets: the run's own is not among those the board brings.
        board: [ticket(2, "[FE-web] Newer", [])],
        allNotes: { "issue-1": [started(400, LOST)] },
        others: { "issue-1": { ...ISSUE, id: "issue-1", identifier: "ENG-1" } },
        recentTasks: [lostTask()],
      });
      const linear = await deps.linear();
      let readFails = true;
      deps.linear = async () => ({
        ...linear,
        getIssue: async (id) => {
          if (readFails) throw new Error("Linear answered 502: Bad Gateway");
          return linear.getIssue(id);
        },
      });
      // Linear cannot give the ticket this minute: the task is not taken for done with.
      expect(await tick(deps)).toEqual({ outcome: "tick" });
      expect(comments).toHaveLength(0);
      readFails = false;
      expect(await tick(deps)).toEqual({ outcome: "tick: ENG-1 said stopped" });
      expect(say.readNote(comments[0]!)).toMatchObject({ kind: "worker_quiet", runId: LOST });
      expect(jobs).toEqual([expect.objectContaining({ kind: "start", deliveryId: `restart-${LOST}` })]);
      expect(world.board).toHaveLength(1);
    });

    it("settles fifty lost runs whose tickets are off Home's board within a few ticks, however slow Linear is", async () => {
      const ids = Array.from({ length: 50 }, (_, i) => (0xa00000000000 + i).toString(16));
      const number = (i: number) => 100 + i;
      const { deps, comments } = ready({
        board: [ticket(2, "[FE-web] Newer", [])],
        allNotes: Object.fromEntries(ids.map((runId, i) => [`issue-${number(i)}`, [started(400, runId)]])),
        others: Object.fromEntries(ids.map((_, i) => [`issue-${number(i)}`, { ...ISSUE, id: `issue-${number(i)}`, identifier: `ENG-${number(i)}` }])),
        recentTasks: ids.map((runId, i) => lostTask({ taskId: `${"d".repeat(20)}${(0x100000000000 + i).toString(16)}`, startedBy: `autopilot/eng-${number(i)}`, runId })),
      });
      // A slow Linear: each call takes a second, and calls made together take it together.
      let clock = NOW;
      deps.now = () => clock;
      const linear = await deps.linear();
      const slow = async <T,>(read: () => Promise<T>): Promise<T> => {
        const from = clock;
        await new Promise((done) => setTimeout(done, 1));
        clock = Math.max(clock, from + 1_000);
        return await read();
      };
      deps.linear = async () => ({
        ...linear,
        getIssue: (id) => slow(() => linear.getIssue(id)),
        notes: (id, marker) => slow(() => linear.notes(id, marker)),
      });
      const said = () => new Set(comments.map((body) => say.readNote(body)?.runId));
      for (let minute = 1; minute <= 8 && said().size < ids.length; minute++) {
        const began = clock;
        await tick(deps);
        // The tick's reads of Linear leave the rest of its minute free.
        expect(clock - began).toBeLessThan(30_000);
        // Every run read is said in the minute it was read.
        expect(said().size).toBeGreaterThanOrEqual(Math.min(ids.length, minute * 10));
      }
      expect(said().size).toBe(ids.length);
      // Each once.
      expect(comments).toHaveLength(ids.length);
    });

    it("reaches every stopped run's ticket off Home's board when each minute's tick lands on a fresh copy of the function", async () => {
      const ids = Array.from({ length: 15 }, (_, i) => (0xb00000000000 + i).toString(16));
      const number = (i: number) => 200 + i;
      const { deps } = ready({
        board: [ticket(2, "[FE-web] Newer", [])],
        allNotes: Object.fromEntries(ids.map((runId, i) => [`issue-${number(i)}`, [started(400, runId)]])),
        others: Object.fromEntries(ids.map((_, i) => [`issue-${number(i)}`, { ...ISSUE, id: `issue-${number(i)}`, identifier: `ENG-${number(i)}` }])),
        recentTasks: ids.map((runId, i) => lostTask({ taskId: `${"e".repeat(20)}${(0x100000000000 + i).toString(16)}`, startedBy: `autopilot/eng-${number(i)}`, runId })),
      });
      const linear = await deps.linear();
      const read: string[] = [];
      deps.linear = async () => ({
        ...linear,
        getIssue: (id) => {
          // By its key: the ticket read by itself (other reads ask by Linear's own id).
          if (id.startsWith("ENG-")) read.push(id);
          return linear.getIssue(id);
        },
      });
      let clock = NOW;
      deps.now = () => clock;
      for (let minute = 0; minute < 2; minute++) {
        // A copy of the function that has just started: it remembers nothing of the minute before.
        deps.webMemory = { ...emptyWebMemory(), teamRead: true, reposRead: true };
        await tick(deps);
        clock += 60_000;
      }
      // All fifteen within two ticks, and none twice before every one was read once.
      expect(new Set(read).size).toBe(ids.length);
      expect(new Set(read.slice(0, ids.length)).size).toBe(ids.length);
    });

    /** ENG-1 as Linear gives it by its own id, so that the restart's run id is worked out from it. */
    const SKI_1 = { ...ISSUE, id: "issue-1", identifier: "ENG-1", title: "[FE-web] Show the total" };
    const restarted = restartRunId(LOST, "issue-1");
    /** A hand-over to the start job that fails while `down` says so. */
    const handOver = (deps: Deps) => {
      const state = { down: true };
      const enqueue = deps.enqueue;
      deps.enqueue = async (job) => {
        if (state.down && job.kind === "start") throw new Error("Lambda answered 429: Rate Exceeded");
        await enqueue(job);
      };
      return state;
    };

    it("hands a promised restart over again each minute until the start job takes it, and starts one run", async () => {
      const { deps, world, comments, jobs, launches } = ready({
        board: [ticket(1, SKI_1.title, [started(40, LOST)])],
        others: { "issue-1": SKI_1 },
        recentTasks: [lostTask()],
      });
      const lambda = handOver(deps);
      expect(await tick(deps)).toEqual({ outcome: "tick: ENG-1 said stopped" });
      expect(comments[0]!.split("\n")).toContain(`It has most likely pushed nothing. ${say.STARTS_AGAIN}`);
      expect(jobs).toHaveLength(0);
      world.board[0]!.notes.push(note(comments[0]!, 2));

      // The next minutes: the note promises a restart the start job has not taken yet.
      lambda.down = false;
      await tick(deps);
      await tick(deps);
      expect(jobs.map((job) => (job.kind === "start" ? job.deliveryId : job.kind))).toEqual([`restart-${LOST}`, `restart-${LOST}`]);
      expect(comments).toHaveLength(1);

      // Both deliveries reach the start job: one run.
      const handed = jobs.splice(0);
      for (const job of handed) await handle(job, deps);
      jobs.push(...handed);
      expect(launches).toHaveLength(1);
      expect(say.readNote(comments[1]!)).toMatchObject({ state: "started", runId: restarted });
      expect(comments).toHaveLength(2);

      // Taken: nothing is handed over again, and the stopped task is done with.
      world.board[0]!.notes.push(note(comments[1]!, 0));
      expect(await tick(deps)).toEqual({ outcome: "tick" });
      expect(await tick(deps)).toEqual({ outcome: "tick" });
      expect(jobs.filter((job) => job.kind === "start")).toHaveLength(2);
    });

    it("does not hand a promise over again while the first start job may still be at work: 90 seconds", async () => {
      const { deps, world, comments, jobs } = ready({
        board: [ticket(1, SKI_1.title, [started(40, LOST)])],
        others: { "issue-1": SKI_1 },
        recentTasks: [lostTask()],
      });
      await tick(deps);
      expect(jobs.filter((job) => job.kind === "start")).toHaveLength(1);
      // Home, or a tick, seconds later: the start job has not written its note yet.
      world.board[0]!.notes.push(note(comments[0]!, 0));
      world.board[0]!.notes[1]!.createdAt = new Date(NOW - 5_000).toISOString();
      deps.webMemory.home = undefined;
      expect((await http(asApp("GET", "/api/home", sessionFor()), deps)).statusCode).toBe(200);
      await tick(deps);
      world.board[0]!.notes[1]!.createdAt = new Date(NOW - 89_999).toISOString();
      await tick(deps);
      expect(jobs.filter((job) => job.kind === "start")).toHaveLength(1);
      // Ninety seconds on, the first start job has written its note or is dead: handed over again.
      world.board[0]!.notes[1]!.createdAt = new Date(NOW - 90_000).toISOString();
      await tick(deps);
      expect(jobs.filter((job) => job.kind === "start")).toHaveLength(2);
      expect(comments).toHaveLength(1);
    });

    it("tells the ticket, and alerts, when a promised restart could not be handed over in fifteen minutes", async () => {
      const { deps, world, comments, jobs } = ready({
        board: [ticket(1, SKI_1.title, [started(40, LOST)])],
        others: { "issue-1": SKI_1 },
        recentTasks: [lostTask()],
      });
      const push = pushing(deps);
      handOver(deps);
      await tick(deps);
      expect(push.sent).toHaveLength(0);
      // Fourteen minutes on, it is still tried.
      world.board[0]!.notes.push(note(comments[0]!, 14));
      await tick(deps);
      expect(comments).toHaveLength(1);
      world.board[0]!.notes[1]!.createdAt = new Date(NOW - 15 * 60_000).toISOString();
      expect(await tick(deps)).toEqual({ outcome: "tick: ENG-1 said stopped" });
      expect(comments).toHaveLength(2);
      expect(say.readNote(comments[1]!)).toMatchObject({ state: "did not start", kind: "could_not_start", runId: restarted });
      expect(comments[1]).toContain(`Run ${LOST} stopped, and Autopilot was to start this ticket again by itself. It tried for 15 minutes and could not start it.`);
      expect(push.sent).toHaveLength(1);
      expect(push.read(0)).toMatchObject({ id: `start:${restarted}`, title: "ENG-1 did not start", path: "/features/ENG-1" });
      expect(jobs).toHaveLength(0);

      // Said: nothing more is tried, said or alerted.
      world.board[0]!.notes.push(note(comments[1]!, 0));
      expect(await tick(deps)).toEqual({ outcome: "tick" });
      expect(comments).toHaveLength(2);
      expect(push.sent).toHaveLength(1);
    });

    /** The start job a promised restart is handed over as, and the scene with its note on the board. */
    const promised = async () => {
      const scene = ready({
        board: [ticket(1, SKI_1.title, [started(40, LOST)])],
        others: { "issue-1": SKI_1 },
        recentTasks: [lostTask()],
      });
      await tick(scene.deps);
      const job = scene.jobs.splice(0).find((each) => each.kind === "start")!;
      expect(job).toMatchObject({ deliveryId: `restart-${LOST}` });
      scene.world.board[0]!.notes.push(note(scene.comments[0]!, 0));
      const cutoff = () => (scene.world.board[0]!.notes[1]!.createdAt = new Date(scene.deps.now() - 15 * 60_000).toISOString());
      return { ...scene, job, cutoff, push: pushing(scene.deps) };
    };

    it("lets a start job that is under way start the promised restart: the cutoff meanwhile says nothing", async () => {
      const { deps, world, comments, launches, job, cutoff, push } = await promised();
      // The cutoff's minute comes while the start job is between its read of the notes and its launch.
      cutoff();
      const launch = deps.launcher.launch.bind(deps.launcher);
      deps.launcher.launch = async (input) => {
        await tick(deps);
        expect(comments).toHaveLength(1);
        return await launch(input);
      };
      expect(await handle(job, deps)).toMatchObject({ outcome: "started", runId: restarted });
      expect(launches).toHaveLength(1);
      expect(comments).toHaveLength(2);
      expect(say.readNote(comments[1]!)).toMatchObject({ state: "started", runId: restarted });
      expect(push.sent).toHaveLength(0);
      // The next minute, the promise is kept: nothing more.
      world.board[0]!.notes.push(note(comments[1]!, 0));
      deps.launcher.launch = launch;
      expect(await tick(deps)).toEqual({ outcome: "tick" });
      expect(comments).toHaveLength(2);
    });

    it("starts nothing and writes nothing for a start job that comes after the cutoff said the restart will not come", async () => {
      const { deps, comments, launches, job, cutoff } = await promised();
      cutoff();
      await tick(deps);
      expect(comments).toHaveLength(2);
      expect(say.readNote(comments[1]!)).toMatchObject({ state: "did not start", runId: restarted });
      expect(await handle({ ...job, receivedAt: deps.now() }, deps)).toMatchObject({ outcome: "ignored" });
      // Also once the cutoff's claim has run out.
      const at = deps.now() + 3 * 60_000;
      deps.now = () => at;
      expect(await handle({ ...job, receivedAt: at }, deps)).toMatchObject({ outcome: "ignored" });
      expect(launches).toHaveLength(0);
      expect(comments).toHaveLength(2);
    });

    it("takes over from a start job that died holding the restart: the next hand-over starts it, or the cutoff says it will not come", async () => {
      for (const then of ["hand-over", "cutoff"] as const) {
        const { deps, comments, launches, job, cutoff } = await promised();
        // A start job took the restart, then died before it did anything.
        const linear = await deps.linear();
        deps.linear = async () => ({
          ...linear,
          commentBodies: async () => {
            throw new Error("the function ran out of time");
          },
          createComment: async () => {
            throw new Error("the function ran out of time");
          },
        });
        await handle(job, deps).catch(() => undefined);
        deps.linear = async () => linear;
        expect(comments).toHaveLength(1);
        // While its claim holds, neither acts.
        expect(await handle(job, deps)).toMatchObject({ outcome: "ignored" });
        expect(launches).toHaveLength(0);
        // Two minutes on, it has run out.
        const at = deps.now() + 2 * 60_000 + 1;
        deps.now = () => at;
        if (then === "hand-over") {
          expect(await handle({ ...job, receivedAt: at }, deps)).toMatchObject({ outcome: "started", runId: restarted });
          expect(launches).toHaveLength(1);
        } else {
          cutoff();
          await tick(deps);
          expect(launches).toHaveLength(0);
          expect(say.readNote(comments[1]!)).toMatchObject({ state: "did not start", runId: restarted });
        }
        expect(comments).toHaveLength(2);
      }
    });

    it("tells the ticket at once, and alerts, when the promised restart will not start: the label is gone", async () => {
      const { deps, comments, jobs } = ready({
        board: [ticket(1, SKI_1.title, [started(40, LOST)])],
        others: { "issue-1": { ...SKI_1, labels: [{ id: "label-bug", name: "Bug" }] } },
        recentTasks: [lostTask()],
      });
      const push = pushing(deps);
      await tick(deps);
      expect(comments).toHaveLength(2);
      expect(comments[0]!.split("\n")).toContain(`It has most likely pushed nothing. ${say.STARTS_AGAIN}`);
      expect(say.readNote(comments[1]!)).toMatchObject({ state: "did not start", runId: restarted });
      expect(comments[1]).toContain("It did not: the ticket no longer carries the autopilot label.");
      expect(push.sent).toHaveLength(1);
      expect(jobs).toHaveLength(0);
    });

    it("never fails: ECS or Linear down is the next minute's to try", async () => {
      const { deps, world, comments } = ready({
        board: [ticket(1, "[FE-web] Show the total", [started(40, LOST)])],
        recentTasks: [lostTask()],
        boardError: new Error("Linear is down"),
      });
      expect(await tick(deps)).toEqual({ outcome: "tick failed" });
      deps.launcher.recentTasks = async () => {
        throw new Error("ECS is down");
      };
      expect(await tick(deps)).toEqual({ outcome: "tick failed" });
      expect(comments).toHaveLength(0);

      // Both back: the run is said, and started again.
      deps.launcher.recentTasks = async () => [lostTask()];
      world.boardError = undefined;
      expect(await tick(deps)).toEqual({ outcome: "tick: ENG-1 said stopped" });
      expect(comments).toHaveLength(1);
    });
  });

  it("names Linear when a ticket's notes cannot be read", async () => {
    const full = Array.from({ length: NOTES_PER_TICKET }, (_, index) =>
      started(100 - index, (0xe00000000000 + index).toString(16)),
    );
    const { deps } = ready({ board: [ticket(1, "[FE-web] Busy ticket", full)] });
    const linear = await deps.linear();
    deps.linear = async () => ({
      ...linear,
      notes: async () => {
        throw new Error("Linear answered 502: Bad Gateway");
      },
    });
    const response = await http(asApp("GET", "/api/home", sessionFor()), deps);
    expect(response.statusCode).toBe(502);
    expect(JSON.parse(response.body)).toMatchObject({ connector: "Linear" });
  });

  it("shows no tickets of Autopilot's before the first label", async () => {
    const { deps, asked } = ready();
    const home = JSON.parse((await http(asApp("GET", "/api/home", sessionFor()), deps)).body) as HomeData;
    expect(home.tickets).toEqual([]);
    expect(home.gates).toEqual([]);
    expect(home.activity).toEqual([]);
    expect(home.pipeline.every((segment) => segment.count === 0)).toBe(true);
    // No pull request is asked about: there is none of Autopilot's yet.
    expect(asked.filter((what) => what.startsWith("github pull"))).toEqual([]);
  });
});

describe("Home, from Autopilot's own record of its notes", () => {
  const working = (runId: string) => [started(30, runId)];
  const home = async (deps: Deps) => {
    deps.webMemory.home = undefined;
    const response = await http(asApp("GET", "/api/home", sessionFor()), deps);
    return { status: response.statusCode, body: JSON.parse(response.body) as HomeData & { error?: string; connector?: string } };
  };

  it("leaves out another install's notes on the ticket, after the record began", async () => {
    const { deps, world } = ready({
      board: [ticket(1, "[FE-web] Show the total", working(RUN))],
      recentTasks: [{ taskId: "d1a03248dd314679b794e2cea585524b", startedBy: "autopilot/eng-1", lastStatus: "RUNNING", runId: RUN }],
      // The record began twenty minutes ago: the run's start is from before it, the other install's notes after.
      notesSince: at(20),
    });
    const before = (await home(deps)).body.tickets.find((row) => row.key === "ENG-1");
    expect(before).toMatchObject({ status: "agent_working" });
    // Another install, with the same key, starts and ends its own run on the ticket.
    world.foreign = { "issue-1": [started(10, "ffffffffffff"), ended({ status: "failed", summary: "Theirs." }, 5, "ffffffffffff")] };
    const after = (await home(deps)).body.tickets.find((row) => row.key === "ENG-1");
    expect(after).toEqual(before);
  });

  it("leaves out another install's notes on a ticket whose record is not made yet, and makes nothing for it", async () => {
    const { deps, world, ownReads, own } = ready({
      board: [ticket(1, "[FE-web] Show the total", working(RUN))],
      recentTasks: [{ taskId: "d1a03248dd314679b794e2cea585524b", startedBy: "autopilot/eng-1", lastStatus: "RUNNING", runId: RUN }],
      notesSince: at(20),
      // No time to make records: the page has the notes Linear gave, as the record would be made of them.
      importMs: 0,
    });
    const before = (await home(deps)).body.tickets.find((row) => row.key === "ENG-1");
    expect(before).toMatchObject({ status: "agent_working" });
    world.foreign = { "issue-1": [started(10, "ffffffffffff"), ended({ status: "failed", summary: "Theirs." }, 5, "ffffffffffff")] };
    const after = (await home(deps)).body.tickets.find((row) => row.key === "ENG-1");
    expect(after).toEqual(before);
    expect(ownReads).toEqual([]);
    expect(own.saved.has(ownNotesKey("issue-1")!)).toBe(false);
  });

  it("says the storage could not be reached when the record cannot be read, and never shows Linear's notes in its place", async () => {
    const { deps } = ready({ board: [ticket(1, "[FE-web] Show the total", working(RUN))], copyError: new Error("S3 answered 503: Slow Down") });
    const { status, body } = await home(deps);
    expect(status).toBe(502);
    expect(body).toMatchObject({ error: "upstream", connector: "AWS" });
  });

  it("makes sixty tickets' records a few at a time on its first build, answers with what it has, and finishes on the next", async () => {
    const board = Array.from({ length: 60 }, (_, i) => ticket(100 + i, `Ticket ${i}`, working((0xb00000000000 + i).toString(16))));
    const { deps, world, ownReads } = ready({ board, ownCommentsMs: 20, importMs: 60 });
    const first = await home(deps);
    expect(first.status).toBe(200);
    expect(first.body.tickets.filter((row) => row.key.startsWith("ENG-1"))).toHaveLength(60);
    const made = new Set(ownReads).size;
    expect(made).toBeGreaterThan(0);
    expect(made).toBeLessThan(60);
    world.importMs = 60_000;
    const second = await home(deps);
    expect(second.status).toBe(200);
    expect(new Set(ownReads).size).toBe(60);
    // The same rows, from the records now as from Linear's notes before.
    expect(second.body.tickets.map((row) => [row.key, row.status])).toEqual(first.body.tickets.map((row) => [row.key, row.status]));
    // A third build asks Linear for no ticket's notes.
    const reads = ownReads.length;
    await home(deps);
    expect(ownReads).toHaveLength(reads);
  });
});
