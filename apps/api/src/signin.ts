import { createHash, randomBytes } from "node:crypto";
import {
  APP_CHALLENGE,
  GITHUB_LOGIN,
  HANDOFF_EMAILS,
  HANDOFF_SECONDS,
  emailHash,
  SESSION_SECONDS,
  isRecord,
  safeEqual,
  signAttempt,
  signHandoff,
  signSession,
  verifyAttempt,
  verifyHandoff,
  type HandoffClaims,
  type HandoffEmails,
  type Identity,
  type NoAccessWhy,
  type Role,
  type Session,
} from "@autopilot/core";
import type { WebConfig } from "./config";
import { safeReason } from "./errors";
import { afterSignIn, claimFirstAdmin, setupAddress } from "./first-run";
import { json, publicBaseUrl, type HttpRequest, type HttpResponse } from "./http";
import type { Deps } from "./ports";
import { moveStamp } from "./stamp";
import type { GitHubPerson } from "@autopilot/connectors/github";
import type { UserGrant } from "@autopilot/connectors/github-user";
import { dropGrant, keepGrant } from "./web/team/github-token";
import { relink } from "./web/team/link";
import { NO_LIST, entryOf, keepMember, keptMembers, teamOrg, type Entry } from "./web/team/members";
import { changePeople, newPerson, type KeptEmails, type KeptPerson } from "./web/team/people";

/**
 * Signing in to the web app with a GitHub account, in three steps.
 *
 * 1. The web app's own page sends the browser here with a form, and from here it goes to
 *    GitHub, asking for `offline_access`: GitHub's permission for the person then comes as an
 *    access token that ends in eight hours and a refresh token that ends in six months.
 * 2. GitHub sends it back with a code. The function trades the code for the person's
 *    identity and that permission, and sends the browser on to the web app. For a person who is
 *    let in (the same check as step three's), the permission is kept in their own secret under
 *    the people's prefix (web/team/github-token.ts), so that what they do from inside Autopilot
 *    is theirs on GitHub; for anyone else it is dropped. It goes nowhere else: not into the
 *    hand-off, the session, an address, a cookie, an answer, a note or a record. Keeping it can
 *    fail without failing the sign-in: Settings then says it is not connected.
 * 3. The web app calls for its session. Only an account on the list gets one; a permission kept
 *    at step two for an account refused here is dropped.
 *
 * The session itself is kept nowhere: signing out is the browser forgetting it, and telling the
 * function, which drops the person's GitHub permission. Three things tie the steps together:
 * - The browser's own word for which page sent the form at step one. Only the web app's page
 *   can begin a sign-in, so nobody else can begin one in a person's browser.
 * - A cookie the function signs. GitHub's answer is only taken from the browser that began
 *   the sign-in, and within ten minutes.
 * - A secret the web app made before step one, and of which it showed only the hash. The
 *   session is only given for that secret, so it goes to the browser that began the
 *   sign-in. What travels in an address between steps two and three is of no use without it.
 */

/** The "__Host-" prefix makes the browser keep the cookie to this exact host, over https. */
export const ATTEMPT_COOKIE = "__Host-autopilot-signin";
/**
 * The same, for an install served over plain http (a machine of one's own, set up in Autopilot):
 * a browser keeps no "__Host-" or Secure cookie there, except on localhost. Used only where the
 * sign-in's own address is http.
 */
export const PLAIN_ATTEMPT_COOKIE = "autopilot-signin";
const ATTEMPT_SECONDS = 10 * 60;

const AUTHORIZE = "https://github.com/login/oauth/authorize";
const AVATAR_HOST = "https://avatars.githubusercontent.com/";

const attemptCookie = (value: string, maxAge: number, plain = false) =>
  plain
    ? `${PLAIN_ATTEMPT_COOKIE}=${value}; Path=/; Max-Age=${maxAge}; HttpOnly; SameSite=Lax`
    : `${ATTEMPT_COOKIE}=${value}; Path=/; Max-Age=${maxAge}; Secure; HttpOnly; SameSite=Lax`;

const random = () => randomBytes(32).toString("base64url");

function redirect(location: string, cookies: string[]): HttpResponse {
  return {
    statusCode: 302,
    headers: { location, "cache-control": "no-store", "referrer-policy": "no-referrer" },
    body: "",
    cookies,
  };
}

const PAGE_HEADERS = {
  "content-type": "text/html; charset=utf-8",
  "cache-control": "no-store",
  "content-security-policy":
    "default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
  "x-content-type-options": "nosniff",
  "referrer-policy": "no-referrer",
};

const page = (head: string, body: string) =>
  [
    '<!doctype html><html lang="en"><head><meta charset="utf-8">',
    '<meta name="viewport" content="width=device-width, initial-scale=1">',
    head,
    "<title>Autopilot</title></head>",
    '<body style="font-family: system-ui, sans-serif; margin: 48px auto; max-width: 480px; padding: 0 24px; color: #0B0B0B">',
    body,
    "</body></html>",
  ].join("");

/**
 * A page for the person, when a sign-in cannot go on. It shows only fixed words.
 * `cookies` is set only where the attempt in the browser is known to be this one: another
 * tab's sign-in may be under way in the same browser, and is not this page's to end.
 */
function stopped(
  statusCode: number,
  words: string,
  web: WebConfig,
  cookies?: string[],
): HttpResponse {
  return {
    statusCode,
    headers: PAGE_HEADERS,
    body: page(
      "",
      '<h1 style="font-size: 20px">Sign-in did not complete</h1>' +
        `<p>${words}</p>` +
        `<p><a href="${web.origin}/" style="color: #7C3AED">Back to Autopilot</a></p>`,
    ),
    ...(cookies ? { cookies } : {}),
  };
}

const inAttribute = (text: string) =>
  text.replace(/&/g, "&amp;").replace(/"/g, "&quot;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

/**
 * The page that takes the browser on to GitHub. It is a page and not a redirect, because the
 * browser came here with a form: a browser holds everything a form's answer redirects to
 * against the sending page's own rules for forms, and the web app's rules name this function
 * and nothing else.
 */
function onward(location: string, cookies: string[]): HttpResponse {
  const address = inAttribute(location);
  return {
    statusCode: 200,
    headers: PAGE_HEADERS,
    body: page(
      `<meta http-equiv="refresh" content="0;url=${address}">`,
      `<p>Taking you to GitHub to sign in.</p><p><a href="${address}" style="color: #7C3AED">Continue</a></p>`,
    ),
    cookies,
  };
}

interface Ready {
  clientSecret: string;
  key: string;
  redirectUri: string;
  /** The sign-in's address is plain http: its cookie is PLAIN_ATTEMPT_COOKIE. */
  plain: boolean;
}

/**
 * What both steps need. Null until the client secret is stored. Asks nobody outside. GitHub sends
 * the person back to the address setup saved, where setup made the App (first-run.ts); else to
 * this function's own.
 */
async function ready(request: HttpRequest, deps: Deps): Promise<Ready | null> {
  const base = setupAddress(deps) ?? publicBaseUrl(request, deps.publicBaseUrl);
  const secrets = await deps.secrets();
  if (!base || !secrets.githubAppClientSecret) return null;
  return {
    clientSecret: secrets.githubAppClientSecret,
    key: secrets.runTokenKey,
    redirectUri: `${base}/auth/callback`,
    plain: base.startsWith("http://"),
  };
}

/**
 * The GitHub App's public client id. The App is asked for it once and it is then
 * remembered, so that calling these routes over and over does not call GitHub each time.
 */
async function clientId(deps: Deps): Promise<string> {
  const memory = deps.webMemory;
  if (!memory.clientId) memory.clientId = (await (await deps.githubApp()).describe()).clientId;
  return memory.clientId;
}

const NOT_SET_UP = "Sign-in is not set up yet.";
const FROM_OWN_PAGE = "It has to be started from Autopilot's own page. Please try again there.";

/** How the person at the screen is shown (and GET /api/session, with their role as it is now). */
export const sessionOf = (who: Identity, role: Role): Session => ({
  login: who.login,
  name: who.name,
  avatarUrl: who.avatarUrl,
  role,
});

/**
 * What GitHub said of the person's emails, each as its keyed hash, for the hand-off: no email
 * goes into an address. Their Linear account is matched from these at step three (team/link.ts).
 */
function emailsFor(person: GitHubPerson, key: string): HandoffEmails {
  const hashes = (emails: readonly string[]) => [...new Set(emails.map((email) => emailHash(email, key)))].slice(0, HANDOFF_EMAILS);
  return {
    verified: hashes(person.verifiedEmails ?? []),
    public: hashes(person.publicEmail ? [person.publicEmail] : []),
    read: Array.isArray(person.verifiedEmails),
  };
}

/**
 * Both steps are pages a person is looking at. So a fault inside is not answered with a
 * bare error: the person gets the same page as for any other stop, and the reason goes
 * where the self-check shows it.
 */
async function asPage(
  route: string,
  run: () => Promise<HttpResponse>,
  deps: Deps,
  web: WebConfig,
): Promise<HttpResponse> {
  try {
    return await run();
  } catch (error) {
    deps.recent.note(route, `failed: ${safeReason(error)}`);
    return stopped(500, "Something is wrong on Autopilot's side. Its self-check shows what.", web);
  }
}

export const startSignIn = (request: HttpRequest, deps: Deps, web: WebConfig) =>
  asPage("POST /auth/start", () => start(request, deps, web), deps, web);

export const finishSignIn = (request: HttpRequest, deps: Deps, web: WebConfig) =>
  asPage("GET /auth/callback", () => finish(request, deps, web), deps, web);

/** In fixed words, for the self-check: why a start was not taken as the web app's own. */
function notFromTheApp(request: HttpRequest, web: WebConfig): string | null {
  if (request.method !== "POST") return "it was not sent as the web app's form";
  const origin = request.headers.origin;
  if (origin === web.origin) return null;
  if (origin === undefined) return "the browser did not say which page sent it";
  return origin === "null" ? "the browser kept back which page sent it" : "another site's page sent it";
}

/** Step one: remember the attempt in a signed cookie and send the browser to GitHub. */
async function start(request: HttpRequest, deps: Deps, web: WebConfig): Promise<HttpResponse> {
  // Only the web app's own page begins a sign-in. A browser says which page a form was sent
  // from, and no other site can make it say the web app's. A link, or another site's form,
  // could otherwise begin a sign-in in somebody's browser with a secret of its maker's own:
  // what that browser came back with would then be theirs to trade in, if they got to see it.
  const stranger = notFromTheApp(request, web);
  if (stranger !== null) {
    deps.recent.note("sign-in", `turned away at the start: ${stranger}`);
    return stopped(403, FROM_OWN_PAGE, web);
  }
  const setup = await ready(request, deps);
  if (!setup) return stopped(503, NOT_SET_UP, web);
  // The web app's half of step three. Without it there would be no way to end this sign-in.
  const challenge = new URLSearchParams(request.rawBody.toString("utf8")).get("challenge") ?? "";
  if (!APP_CHALLENGE.test(challenge)) return stopped(400, FROM_OWN_PAGE, web);
  const client = await clientId(deps);
  if (!client) return stopped(503, NOT_SET_UP, web);

  const state = random();
  const verifier = random();
  const exp = Math.floor(deps.now() / 1000) + ATTEMPT_SECONDS;
  const query = new URLSearchParams({
    client_id: client,
    redirect_uri: setup.redirectUri,
    state,
    // GitHub gets only the hash. The verifier itself stays in the cookie until step two.
    code_challenge: createHash("sha256").update(verifier).digest("base64url"),
    code_challenge_method: "S256",
    allow_signup: "false",
    // An expiring permission with a refresh token, whatever the App's own setting: Autopilot
    // renews it while it acts for the person (web/team/github-token.ts).
    scope: "offline_access",
  });
  return onward(`${AUTHORIZE}?${query.toString()}`, [
    attemptCookie(signAttempt({ state, verifier, challenge, exp }, setup.key), ATTEMPT_SECONDS, setup.plain),
  ]);
}

/** Step two: GitHub sent the browser back. Find out who it is, and send them on to the web app. */
async function finish(request: HttpRequest, deps: Deps, web: WebConfig): Promise<HttpResponse> {
  const setup = await ready(request, deps);
  if (!setup) return stopped(503, NOT_SET_UP, web);

  const params = new URLSearchParams(request.query);
  const nowSeconds = Math.floor(deps.now() / 1000);
  const attempt = verifyAttempt(request.cookies[setup.plain ? PLAIN_ATTEMPT_COOKIE : ATTEMPT_COOKIE], setup.key, nowSeconds);
  const state = params.get("state") ?? "";
  if (!attempt || !safeEqual(Buffer.from(attempt.state), Buffer.from(state))) {
    deps.recent.note("sign-in", "turned away: not begun in this browser, or older than ten minutes");
    // The cookie is left as it is. It may be a later sign-in's, begun in another tab.
    return stopped(
      400,
      "It was not started in this browser, or it took longer than ten minutes. Please try again.",
      web,
    );
  }
  // From here on the attempt in the browser is this one, and it ends here whatever happens.
  const clear = [attemptCookie("", 0, setup.plain)];

  // The person pressed Cancel on GitHub.
  if (params.has("error")) return redirect(`${web.origin}/`, clear);

  const code = params.get("code") ?? "";
  if (!/^[A-Za-z0-9_-]{1,200}$/.test(code)) {
    return stopped(400, "GitHub sent no sign-in code. Please try again.", web, clear);
  }

  // Only now is anyone outside asked anything: the browser has shown it began this sign-in.
  const client = await clientId(deps);
  if (!client) return stopped(503, NOT_SET_UP, web, clear);
  const found = await deps.identifyPerson({
    clientId: client,
    clientSecret: setup.clientSecret,
    code,
    redirectUri: setup.redirectUri,
    codeVerifier: attempt.verifier,
  });
  if (!found) {
    deps.recent.note("sign-in", "turned away: GitHub did not accept the code");
    return stopped(400, "GitHub did not accept this sign-in. Please try again.", web, clear);
  }
  // The permission is held apart from here on, and only ever goes to the person's own secret.
  const { grant, ...person } = found;

  if (!GITHUB_LOGIN.test(person.login)) {
    deps.recent.note("sign-in", "turned away: GitHub gave an account name that is not one");
    return stopped(400, "GitHub did not say who is signing in. Please try again.", web, clear);
  }

  const avatarUrl =
    person.avatarUrl && person.avatarUrl.startsWith(AVATAR_HOST) && person.avatarUrl.length <= 200 ? person.avatarUrl : null;
  if (grant) await keepIfLetIn(deps, web, { id: person.id, login: person.login, avatarUrl }, grant);

  // Whether the account may come in is decided at step three, where the session is given.
  // This only says who signed in, to the browser that holds the secret behind the challenge.
  const handoff = signHandoff(
    {
      v: 1,
      id: person.id,
      login: person.login,
      name: person.name ? person.name.slice(0, 80) : null,
      avatarUrl,
      challenge: attempt.challenge,
      exp: nowSeconds + HANDOFF_SECONDS,
      emails: emailsFor(person, setup.key),
    },
    setup.key,
  );
  // After "#": the browser keeps that part to itself and sends it to no server. While setup is
  // open, back to its page, where the first admin goes on.
  return redirect(`${web.origin}${afterSignIn(deps)}#handoff=${handoff}`, clear);
}

/**
 * Keeps the person's GitHub permission when they are let in, by step three's own check, asked
 * now: the permission exists only here, and must not travel to step three. Never fails the
 * sign-in: when it cannot be kept, or GitHub cannot say who may come in, it is not kept.
 */
async function keepIfLetIn(deps: Deps, web: WebConfig, who: Pick<HandoffClaims, "id" | "login" | "avatarUrl">, grant: UserGrant): Promise<void> {
  try {
    const entry = await admit(deps, web, who);
    if ("down" in entry || "refused" in entry) return;
    await keepGrant(deps, who, grant);
  } catch (error) {
    deps.recent.note("sign-in", `could not keep ${who.login}'s GitHub permission: ${safeReason(error)}`);
  }
}

function readBody(raw: Buffer): unknown {
  try {
    return JSON.parse(raw.toString("utf8"));
  } catch {
    return null;
  }
}

/**
 * Step three: the web app trades what the browser was sent back with for a session. It has
 * to show the secret whose hash it gave at step one. An address can be seen in a browser's
 * history or be handed to someone as a link. The secret was in no address, and this call is
 * the first time it leaves the browser that made it.
 *
 * Nothing is kept of a hand-off, so the same pair works again until its two minutes are
 * over. Both halves are needed each time.
 */
export async function openSession(
  request: HttpRequest,
  deps: Deps,
  web: WebConfig,
): Promise<HttpResponse> {
  const sent = readBody(request.rawBody);
  if (!isRecord(sent) || typeof sent.handoff !== "string" || typeof sent.secret !== "string") {
    return json(400, { error: "bad request" });
  }
  const key = (await deps.secrets()).runTokenKey;
  const nowSeconds = Math.floor(deps.now() / 1000);
  const who = verifyHandoff(sent.handoff, key, nowSeconds);
  // A secret has the shape of its hash: 32 bytes, written in base64url.
  const shown = APP_CHALLENGE.test(sent.secret)
    ? createHash("sha256").update(sent.secret).digest("base64url")
    : "";
  if (!who || !safeEqual(Buffer.from(shown), Buffer.from(who.challenge))) {
    return json(401, { error: "sign in" });
  }
  // During setup the page sends the setup code too: who holds it is the first admin (first-run.ts).
  const first = sent.setup !== undefined && (await claimFirstAdmin(deps, sent.setup, who));
  const entry: Entry | { down: string } = first ? { role: "admin", fixed: true } : await admit(deps, web, who);
  if ("down" in entry) {
    deps.recent.note("sign-in", `could not check ${who.login} with GitHub: ${entry.down}`);
    return json(503, { error: "GitHub cannot be reached" });
  }
  if ("refused" in entry) {
    deps.recent.note("sign-in", `refused ${who.login}: ${REFUSED_WHY[entry.refused]}`);
    // A permission step two kept is not kept for an account refused here.
    await dropGrant(deps, who.id, who.login, "not let in");
    return json(403, { error: "no access", login: who.login, org: await teamOrg(deps), why: entry.refused });
  }
  await signedIn(deps, who);
  // Their Linear account, matched from what GitHub and Linear say of them: never their own pick.
  await relink(deps, web);

  const token = signSession(
    {
      v: 1,
      id: who.id,
      login: who.login,
      name: who.name,
      avatarUrl: who.avatarUrl,
      exp: nowSeconds + SESSION_SECONDS,
    },
    key,
  );
  deps.recent.note("sign-in", `signed in ${who.login}`);
  // Settings, Team shows when each person last signed in, and a newcomer.
  await moveStamp(deps);
  return json(200, { token, session: sessionOf(who, entry.role) });
}

const REFUSED_WHY: Record<NoAccessWhy, string> = {
  "not-member": `not a member of the organization`,
  "install-only": "not one of the accounts set at install, and the organization's members cannot be read",
  unread: "not one of the accounts set at install, and GitHub has not given the members for over an hour",
};

/**
 * Step three's check: the accounts set at install come in. Anyone else is asked about with
 * GitHub at once, so a person added a minute ago comes in, with the role they have now; they are
 * put in the kept list for their next calls. When GitHub cannot be asked, the kept list decides.
 */
async function admit(deps: Deps, web: WebConfig, who: Pick<HandoffClaims, "id" | "login" | "avatarUrl">): Promise<Entry | { down: string }> {
  if (web.adminIds.includes(who.id)) return { role: "admin", fixed: true };
  const team = deps.ui.team;
  if (!team.objects) return NO_LIST;
  const org = await teamOrg(deps);
  if (!org) return { refused: "install-only" };
  let member: { id: number; owner: boolean } | null;
  try {
    const access = await team.orgAccess(org);
    if (!access?.members) return { refused: "install-only" };
    member = await team.membership(access.installationId, org, who.login);
  } catch (error) {
    const kept = entryOf(await keptMembers(deps), who.id, deps.now());
    return "refused" in kept && kept.refused === "unread" ? { down: safeReason(error) } : kept;
  }
  // The login is the account's name now; its number is who it is. A name given up and taken by
  // someone else is someone else.
  if (member === null || member.id !== who.id) return { refused: "not-member" };
  await keepMember(deps, { id: who.id, login: who.login, avatarUrl: who.avatarUrl, owner: member.owner });
  return { role: member.owner ? "admin" : "member", fixed: false };
}

/**
 * Keeps that the person signed in: when, their name and picture as GitHub gave them, and what it
 * said of their emails, as hashes. Null when nothing could be kept: signing in never fails for it.
 */
async function signedIn(deps: Deps, who: HandoffClaims): Promise<KeptPerson | null> {
  const at = new Date(deps.now()).toISOString();
  const emails: KeptEmails | undefined = who.emails && {
    emails: [...who.emails.verified.map((hash) => ({ hash, kind: "verified" as const })), ...who.emails.public.map((hash) => ({ hash, kind: "public" as const }))],
    read: who.emails.read,
    at,
  };
  try {
    const changed = await changePeople(deps, (doc) => {
      const before = doc.people[String(who.id)] ?? newPerson(who.login);
      const person: KeptPerson = {
        ...before,
        login: who.login,
        name: who.name,
        avatarUrl: who.avatarUrl,
        lastSignedInAt: at,
        ...(emails ? { github: emails } : {}),
      };
      return { v: 1, people: { ...doc.people, [String(who.id)]: person } };
    });
    return changed === null || "refused" in changed ? null : (changed.people[String(who.id)] ?? null);
  } catch (error) {
    deps.recent.note("sign-in", `could not keep that ${who.login} signed in: ${safeReason(error)}`);
    return null;
  }
}
