import { TEST_ORG } from "../../../packages/core/test/repositories";
import { describe, expect, it } from "vitest";
import { SHIPPED_MODELS, signSession, type Session, type TeamData } from "@autopilot/core";
import type { GitHubPerson, OrgMember } from "@autopilot/connectors/github";
import type { LinearTeamPerson } from "@autopilot/connectors/linear";
import { createHash } from "node:crypto";
import type { Deps, ObjectStorePort } from "../src/ports";
import { STAMP_KEY } from "../src/stamp";
import { selfcheck } from "../src/selfcheck";
import { tick } from "../src/tick";
import { WEB_ROUTES } from "../src/web";
import { MEMBERS_KEY, refreshMembers } from "../src/web/team/members";
import { PEOPLE_KEY, type PeopleDoc } from "../src/web/team/people";
import { NOW, RUN_KEY, checkedKey, http, httpEvent, madeUpOrg, setup, taggedObjects, teamPortWith, type MadeUpOrg, type World } from "./world";

/**
 * The team: who may come in (the accounts set at install, and the GitHub organization's members),
 * as what (owners are admins), which routes only an admin may call, and each person's Linear
 * account. GitHub, Linear and the bucket are made up.
 */

const ORIGIN = "https://autopilot.example.com";
const NOW_SECONDS = NOW / 1000;
const MINUTE = 60_000;

const FIXED = { id: 4242, login: "set-at-install", name: "Set At Install", avatarUrl: null };
const WEB_ON: World["web"] = { state: "on", config: { origin: ORIGIN, adminIds: [FIXED.id] } };
const OWNER: OrgMember = { id: 11, login: "org-owner", avatarUrl: null, owner: true };
const DEV: OrgMember = { id: 12, login: "backend-dev", avatarUrl: null, owner: false };
const QA: OrgMember = { id: 13, login: "qa-tester", avatarUrl: null, owner: false };
const LINEAR: LinearTeamPerson[] = [
  { id: "lin-dev", name: "Backend Dev", email: "dev@example.com", avatarUrl: null },
  { id: "lin-qa", name: "QA Tester", email: "qa@example.com", avatarUrl: null },
  { id: "lin-lead", name: "Lead", email: "lead@example.com", avatarUrl: null },
];

/** The change stamp in the same made-up bucket, so a test can count its moves. */
function stampObjects(saved: Map<string, unknown>): ObjectStorePort & { moves: () => number } {
  let moves = 0;
  return {
    getJson: async (key) => structuredClone(saved.get(checkedKey(key)) ?? null),
    putJson: async (key, value) => {
      if (checkedKey(key) === STAMP_KEY) moves++;
      saved.set(key, structuredClone(value));
    },
    uploadUrl: async () => "https://example.com/upload",
    downloadUrl: async () => "https://example.com/download",
    moves: () => moves,
  };
}

/** A copy of the function with the web app on, the organization made up, and a clock a test moves. */
function team(change: { org?: Partial<MadeUpOrg>; person?: GitHubPerson | null } = {}) {
  const org = madeUpOrg({ members: [OWNER, DEV, QA], linear: LINEAR, ...change.org });
  const bucket = taggedObjects();
  const stamp = stampObjects(bucket.saved);
  const clock = { now: NOW };
  const made = setup({ web: WEB_ON, clientSecret: "client-secret-value", person: change.person ?? null });
  made.deps.ui.team = teamPortWith(bucket, org);
  made.deps.ui.objects = stamp;
  made.deps.now = () => clock.now;
  return { ...made, org, bucket, stamp, clock };
}

const who = (member: OrgMember | typeof FIXED) => ({ id: member.id, login: member.login, name: null, avatarUrl: null });
const tokenFor = (member: OrgMember | typeof FIXED) => signSession({ v: 1, ...who(member), exp: NOW_SECONDS + 24 * 3600 }, RUN_KEY);

const call = (deps: Deps, method: string, path: string, as: OrgMember | typeof FIXED, body?: unknown) =>
  http(
    httpEvent(method, path, body === undefined ? "" : JSON.stringify(body), {
      origin: ORIGIN,
      authorization: `Bearer ${tokenFor(as)}`,
      ...(body === undefined ? {} : { "content-type": "application/json" }),
    }),
    deps,
  );

const bodyOf = (response: { body: string }) => JSON.parse(response.body) as Record<string, unknown>;

// Signing in, as the web app's page and GitHub's redirect make it (web.test.ts has every step).
const SECRET = "tab-secret-0123456789-abcdefghijklmnopqrstu";
const CHALLENGE = createHash("sha256").update(SECRET).digest("base64url");

async function signIn(deps: Deps) {
  const start = await http(
    httpEvent("POST", "/auth/start", `challenge=${CHALLENGE}`, { "content-type": "application/x-www-form-urlencoded", origin: ORIGIN }),
    deps,
  );
  const onward = new URL(/content="0;url=([^"]+)"/.exec(start.body)![1]!.replaceAll("&amp;", "&"));
  const back = await http(
    {
      ...httpEvent("GET", `/auth/callback?code=code-from-github&state=${onward.searchParams.get("state")}`),
      cookies: [start.cookies![0]!.split(";")[0]!],
    },
    deps,
  );
  const handoff = (back.headers.location ?? "").split("#handoff=")[1] ?? "";
  const session = await http(
    httpEvent("POST", "/auth/session", JSON.stringify({ handoff, secret: SECRET }), { origin: ORIGIN, "content-type": "application/json" }),
    deps,
  );
  return { handoff, session };
}

const people = (saved: Map<string, unknown>) => (saved.get(PEOPLE_KEY) as PeopleDoc | undefined)?.people ?? {};

describe("who may come in", () => {
  it("lets an organization's member in at sign-in as a member, and an owner as an admin, asking GitHub at once", async () => {
    const { deps, org, bucket } = team({ person: { ...who(DEV), publicEmail: null, verifiedEmails: null } });
    const { session } = await signIn(deps);
    expect(session.statusCode).toBe(200);
    const opened = bodyOf(session).session as Session;
    // Straight in: nobody is asked which Linear account is theirs.
    expect(opened).toEqual({ login: DEV.login, name: null, avatarUrl: null, role: "member" });
    // Then their Linear account is matched from what Linear says.
    expect(org.asked).toEqual(["access", "membership backend-dev", "linear ENG"]);
    // In the kept list for the next call, without waiting for the tick.
    expect(JSON.stringify(bucket.saved.get(MEMBERS_KEY))).toContain('"login":"backend-dev"');
    expect(bodyOf(await call(deps, "GET", "/api/session", DEV)).role).toBe("member");
    expect(people(bucket.saved)["12"]?.lastSignedInAt).toBe(new Date(NOW).toISOString());

    const owner = team({ person: { ...who(OWNER), publicEmail: null } });
    expect((bodyOf((await signIn(owner.deps)).session).session as Session).role).toBe("admin");
  });

  it("turns away an account outside the organization, and one whose name now belongs to another account", async () => {
    const stranger = team({ person: { id: 99, login: "stranger", name: null, avatarUrl: null } });
    const refused = (await signIn(stranger.deps)).session;
    expect(refused.statusCode).toBe(403);
    expect(bodyOf(refused)).toEqual({ error: "no access", login: "stranger", org: TEST_ORG, why: "not-member" });

    // GitHub's number for the account is who it is: the name alone lets nobody in.
    const renamed = team({ person: { id: 77, login: DEV.login, name: null, avatarUrl: null } });
    expect(bodyOf((await signIn(renamed.deps)).session)).toMatchObject({ error: "no access", why: "not-member" });
  });

  it("lets only the accounts set at install in while the organization has not granted Members, and asks GitHub nothing for them", async () => {
    const access = { ...madeUpOrg().access!, members: false };
    const member = team({ org: { access }, person: who(DEV) });
    expect(bodyOf((await signIn(member.deps)).session)).toMatchObject({ error: "no access", why: "install-only" });

    const fixed = team({ org: { access }, person: FIXED });
    const { session } = await signIn(fixed.deps);
    expect((bodyOf(session).session as Session).role).toBe("admin");
    // Only Linear, to match their account.
    expect(fixed.org.asked).toEqual(["linear ENG"]);
  });

  it("keeps the organization's members, reads them once a minute, and moves the stamp only when someone joins, leaves or changes role", async () => {
    const { deps, org, stamp, clock } = team();
    expect(await refreshMembers(deps)).toBe(`team: 3 in ${TEST_ORG}`);
    expect(org.asked).toEqual(["access", "members"]);
    expect(stamp.moves()).toBe(1);
    // Within the minute: nobody is asked.
    expect(await refreshMembers(deps)).toBe("");
    expect(org.asked).toHaveLength(2);

    clock.now += MINUTE + 1;
    expect(await refreshMembers(deps)).toBe("");
    expect(org.asked).toHaveLength(4);
    expect(stamp.moves()).toBe(1);

    org.members = [OWNER, QA];
    clock.now += MINUTE + 1;
    expect(await refreshMembers(deps)).toBe(`team: 2 in ${TEST_ORG}`);
    expect(stamp.moves()).toBe(2);
  });

  it("shuts out someone removed in GitHub on their next call after the list is read, and works the role out on every call", async () => {
    const { deps, org, clock } = team();
    await refreshMembers(deps);
    expect(bodyOf(await call(deps, "GET", "/api/session", DEV)).role).toBe("member");

    // Made an owner: an admin from the next read on, without signing in again.
    org.members = [OWNER, { ...DEV, owner: true }, QA];
    clock.now += MINUTE + 1;
    await refreshMembers(deps);
    expect(bodyOf(await call(deps, "GET", "/api/session", DEV)).role).toBe("admin");

    org.members = [OWNER, QA];
    clock.now += MINUTE + 1;
    await refreshMembers(deps);
    const out = await call(deps, "GET", "/api/session", DEV);
    expect(out.statusCode).toBe(403);
    expect(bodyOf(out)).toEqual({ error: "no access", login: DEV.login, org: TEST_ORG, why: "not-member" });
  });

  it("goes on with a list up to an hour old while GitHub does not answer, then lets in only the accounts set at install", async () => {
    const { deps, org, clock } = team({ person: who(DEV) });
    await refreshMembers(deps);
    org.down = new Error("GitHub is down");

    clock.now += 59 * MINUTE;
    expect(await refreshMembers(deps)).toBe("");
    expect((await call(deps, "GET", "/api/session", DEV)).statusCode).toBe(200);
    // Signing in goes by the list too.
    expect((await signIn(deps)).session.statusCode).toBe(200);

    clock.now += 2 * MINUTE;
    const out = await call(deps, "GET", "/api/session", DEV);
    expect(bodyOf(out)).toMatchObject({ error: "no access", why: "unread" });
    expect(bodyOf(await call(deps, "GET", "/api/session", FIXED)).role).toBe("admin");
    // A sign-in that cannot be checked is not refused as if it were: GitHub is said to be down.
    const late = (await signIn(deps)).session;
    expect(late.statusCode).toBe(503);
    expect(bodyOf(late)).toEqual({ error: "GitHub cannot be reached" });
  });

  it("reads the members in the tick, and the self-check says how many and when", async () => {
    const { deps, org, clock } = team();
    await tick(deps);
    // And matches each person's Linear account again.
    expect(org.asked).toEqual(["access", "members", "linear ENG"]);
    clock.now += 2 * MINUTE;
    const check = (await selfcheck(deps)).checks.find((one) => one.name === "web app sign-in");
    expect(check?.detail).toBe(`for ${ORIGIN}, 1 account(s) set at install; 3 member(s) of ${TEST_ORG}, read 2 min ago`);
  });
});

describe("who may come in, on a copy that kept the list before another copy changed it", () => {
  /**
   * Two copies of the function with one bucket and one clock. `here` read the list half a minute
   * ago, so it keeps it for half a minute more; `there` reads it from GitHub again a minute after
   * it last did, as the tick does, and moves the stamp. Reads of the list and of the stamp, by
   * either copy, are counted.
   */
  async function copies() {
    const org = madeUpOrg({ members: [OWNER, DEV, QA], linear: LINEAR });
    const bucket = taggedObjects();
    const stamp = stampObjects(bucket.saved);
    const clock = { now: NOW };
    const reads = { list: 0, stamp: 0 };
    const getTagged = bucket.getJsonTagged;
    bucket.getJsonTagged = async (key) => {
      if (key === MEMBERS_KEY) reads.list++;
      return getTagged(key);
    };
    const getJson = stamp.getJson;
    stamp.getJson = async (key) => {
      if (key === STAMP_KEY) reads.stamp++;
      return getJson(key);
    };
    const copy = () => {
      const made = setup({ web: WEB_ON, person: null });
      made.deps.ui.team = teamPortWith(bucket, org);
      made.deps.ui.objects = stamp;
      made.deps.now = () => clock.now;
      return made;
    };
    const here = copy();
    const there = copy();
    await refreshMembers(there.deps);
    clock.now += 30_000;
    // Here, a moment ago: the list as it was, and the stamp as it was.
    expect(bodyOf(await call(here.deps, "GET", "/api/session", OWNER)).role).toBe("admin");
    expect(bodyOf(await call(here.deps, "GET", "/api/session", DEV)).role).toBe("member");
    /** GitHub says `members` from now on, and the other copy reads them, keeps them and moves the stamp. */
    const change = async (members: OrgMember[]) => {
      org.members = members;
      clock.now += 31_000;
      expect(await refreshMembers(there.deps)).not.toBe("");
      clock.now += 1_000;
      reads.list = 0;
      reads.stamp = 0;
    };
    return { here, there, org, reads, clock, change };
  }
  const pauseAs = (deps: Deps, as: OrgMember | typeof FIXED) => call(deps, "POST", "/api/pause", as, { paused: true });

  it("refuses an owner made a member since on an admin's route at once, a write as a read, and the route is not asked", async () => {
    const { here, change } = await copies();
    await change([{ ...OWNER, owner: false }, DEV, QA]);
    const write = await pauseAs(here.deps, OWNER);
    expect([write.statusCode, bodyOf(write)]).toEqual([403, { error: "admins only" }]);
    expect(here.config.saved.pause).toBeUndefined();
    const read = await call(here.deps, "GET", "/api/settings/runs-at-once", OWNER);
    expect([read.statusCode, bodyOf(read)]).toEqual([403, { error: "admins only" }]);
    expect(bodyOf(await call(here.deps, "GET", "/api/session", OWNER)).role).toBe("member");
  });

  it("tells the session of an owner made a member since that they are a member", async () => {
    const { here, reads, change } = await copies();
    await change([{ ...OWNER, owner: false }, DEV, QA]);
    const session = await call(here.deps, "GET", "/api/session", OWNER);
    expect([session.statusCode, bodyOf(session).role]).toEqual([200, "member"]);
    // The stamp once, and the list again because the stamp moved.
    expect(reads).toEqual({ list: 1, stamp: 1 });
  });

  it("refuses a person taken out of the organization since as one not in it", async () => {
    const { here, change } = await copies();
    await change([OWNER, QA]);
    for (const [method, path] of [["GET", "/api/home"], ["GET", "/api/session"], ["GET", "/api/stamp"]] as const) {
      const out = await call(here.deps, method, path, DEV);
      expect([path, out.statusCode, bodyOf(out)]).toEqual([path, 403, { error: "no access", login: DEV.login, org: TEST_ORG, why: "not-member" }]);
    }
  });

  it("lets a member made an owner since into an admin's route at once", async () => {
    const { here, change } = await copies();
    await change([OWNER, { ...DEV, owner: true }, QA]);
    expect((await pauseAs(here.deps, DEV)).statusCode).toBe(200);
    expect(here.config.saved.pause).toMatchObject({ paused: true });
  });

  it("reads the list no more while nothing has changed, and the stamp once for each call", async () => {
    const { here, reads, clock } = await copies();
    clock.now += 1_000;
    reads.list = 0;
    reads.stamp = 0;
    expect((await pauseAs(here.deps, OWNER)).statusCode).toBe(200);
    expect(reads).toEqual({ list: 0, stamp: 1 });
    // The pause moved the stamp, by this copy: what it kept from before is read again, once.
    clock.now += 1_000;
    expect((await call(here.deps, "GET", "/api/home", DEV)).statusCode).toBe(200);
    expect((await call(here.deps, "GET", "/api/home", DEV)).statusCode).toBe(200);
    expect(reads).toEqual({ list: 1, stamp: 3 });
    // The stamp's own route: one read of it, and its answer as before.
    reads.stamp = 0;
    const stamped = await call(here.deps, "GET", "/api/stamp", DEV);
    expect([stamped.statusCode, typeof bodyOf(stamped).stamp]).toEqual([200, "string"]);
    expect(reads.stamp).toBe(1);
  });

  it("reads nothing of the bucket for a call that is not signed in, or whose session does not verify", async () => {
    const { here, reads } = await copies();
    reads.list = 0;
    reads.stamp = 0;
    const expired = signSession({ v: 1, ...who(OWNER), exp: NOW_SECONDS - 60 }, RUN_KEY);
    const forged = signSession({ v: 1, ...who(OWNER), exp: NOW_SECONDS + 3600 }, "f".repeat(40));
    for (const authorization of [undefined, "Bearer not-a-session", `Bearer ${expired}`, `Bearer ${forged}`]) {
      for (const [method, path] of [["GET", "/api/stamp"], ["GET", "/api/session"], ["POST", "/api/pause"]] as const) {
        const out = await http(httpEvent(method, path, method === "POST" ? "{}" : "", { origin: ORIGIN, ...(authorization ? { authorization } : {}) }), here.deps);
        expect([path, out.statusCode]).toEqual([path, 401]);
      }
    }
    expect(reads).toEqual({ list: 0, stamp: 0 });
  });

  it("lets the accounts set at install in as admins whatever the list says", async () => {
    const { here, change } = await copies();
    await change([{ ...OWNER, owner: false }, QA]);
    expect((await pauseAs(here.deps, FIXED)).statusCode).toBe(200);
    expect(bodyOf(await call(here.deps, "GET", "/api/session", FIXED)).role).toBe("admin");
  });
});

/** Every route only an admin may call. A new route that is an admin's must be added here. */
const ADMIN_ROUTES = [
  "GET /api/people",
  // Test the runner: it starts a worker on the install's machine.
  "GET /api/runners/check",
  "GET /api/security/settings",
  "GET /api/settings/connectors",
  "GET /api/settings/connectors/config",
  "GET /api/settings/models",
  "GET /api/settings/repositories",
  "GET /api/settings/run-auto",
  "GET /api/settings/runs-at-once",
  "GET /api/settings/skills/imported/:name",
  "GET /api/settings/skills/imported/:name/newer",
  "GET /api/settings/skills/looks/:look",
  "GET /api/settings/team",
  "GET /api/settings/tools",
  "POST /api/pause",
  "POST /api/people/:id/linear",
  "POST /api/runners/check",
  "POST /api/security/findings/:id/state",
  "POST /api/settings/connectors/:field/key",
  "POST /api/settings/connectors/:field/put-back",
  "POST /api/settings/connectors/:field/save",
  "POST /api/settings/connectors/:field/test",
  "POST /api/settings/connectors/test",
  "POST /api/settings/models/check",
  "POST /api/settings/models/default",
  "POST /api/settings/models/remove",
  "POST /api/settings/run-auto",
  "POST /api/settings/runs-at-once",
  "POST /api/settings/skills/changes/:from/:to/read",
  "POST /api/settings/skills/copies/:copy/read",
  "POST /api/settings/skills/imported",
  "POST /api/settings/skills/imported/:name/newer/move",
  "POST /api/settings/skills/imported/:name/newer/read",
  "POST /api/settings/skills/imported/:name/remove",
  "POST /api/settings/skills/look",
  "POST /api/settings/tools",
  "POST /api/settings/tools/:id/remove",
  "POST /api/settings/tools/:id/test",
  "PUT /api/security/settings",
  "PUT /api/settings/repositories",
  "PUT /api/settings/skills",
];

describe("what only an admin may do", () => {
  it("marks the organization's settings, Pause and settling a finding as an admin's, and nothing else", () => {
    const marked = WEB_ROUTES.filter((route) => route.admin).map((route) => `${route.method} ${route.path}`);
    expect(marked.sort()).toEqual(ADMIN_ROUTES);
    // Every setting is the organization's, but a person's own account and their own Claude token,
    // and the skills library and each repository's own skills, which a member reads and does not change (Team, step 4).
    const readable = (route: { method: string; path: string }) =>
      route.method === "GET" && (route.path === "/api/settings/skills" || route.path === "/api/settings/skills/repos/:repo");
    const settings = WEB_ROUTES.filter((route) => route.path.startsWith("/api/settings/") && route.path !== "/api/settings/account" && !route.path.startsWith("/api/settings/account/") && !readable(route));
    expect(settings.every((route) => route.admin)).toBe(true);
  });

  it("refuses a member on every one of them with 'admins only', never 'no access', and asks the route nothing", async () => {
    const { deps } = team();
    await refreshMembers(deps);
    for (const route of WEB_ROUTES.filter((one) => one.admin)) {
      const path = route.path.replace(/:[a-z]+/g, "x");
      const answer = await call(deps, route.method, path, DEV, route.method === "GET" ? undefined : {});
      expect([route.path, answer.statusCode, bodyOf(answer)]).toEqual([route.path, 403, { error: "admins only" }]);
    }
  });

  it("lets a member do the team's work, and tells the frame their role", async () => {
    const { deps } = team();
    await refreshMembers(deps);
    expect((await call(deps, "GET", "/api/settings/account", DEV)).statusCode).toBe(200);
    const shell = await call(deps, "GET", "/api/shell", DEV);
    expect(bodyOf(shell)).toMatchObject({ role: "member", attention: [] });
    // The models a person may pick come with the frame, to a member too (Settings, Models is an admin's).
    expect(bodyOf(shell).models).toEqual(SHIPPED_MODELS);
    expect(bodyOf(await call(deps, "GET", "/api/shell", OWNER)).role).toBe("admin");
  });
});

describe("each person's Linear account", () => {
  const email = (doc: Map<string, unknown>, id: number) => people(doc)[String(id)]?.linear;

  it("is matched at sign-in by a verified email, sure, and no email travels in the address", async () => {
    const { deps, bucket } = team({ person: { ...who(DEV), publicEmail: null, verifiedEmails: ["Dev@Example.com", "other@example.com"] } });
    const { handoff, session } = await signIn(deps);
    expect(Buffer.from(handoff.split(".")[0] ?? "", "base64url").toString()).not.toContain("@");
    expect(handoff).not.toContain("example.com");
    expect(session.statusCode).toBe(200);
    expect(email(bucket.saved, DEV.id)).toMatchObject({ account: { id: "lin-dev" }, how: "email", by: null, confidence: "sure", basis: "verified-email" });
    // Kept to match by again: hashes, never the emails.
    const kept = people(bucket.saved)[String(DEV.id)]?.github;
    expect(kept).toMatchObject({ read: true });
    expect(kept?.emails.map((one) => one.kind)).toEqual(["verified", "verified"]);
    expect(JSON.stringify(bucket.saved.get(PEOPLE_KEY))).not.toContain("other@example.com");
  });

  it("is matched by a public email or by name, likely, when the App may not read the verified ones", async () => {
    const byPublic = team({ person: { ...who(DEV), publicEmail: "dev@example.com", verifiedEmails: null } });
    await signIn(byPublic.deps);
    expect(email(byPublic.bucket.saved, DEV.id)).toMatchObject({ account: { id: "lin-dev" }, how: "email", confidence: "likely", basis: "public-email" });
    expect(people(byPublic.bucket.saved)[String(DEV.id)]?.github?.read).toBe(false);

    const byName = team({ person: { ...who(QA), name: "Tester QA", publicEmail: null, verifiedEmails: [] } });
    await signIn(byName.deps);
    expect(email(byName.bucket.saved, QA.id)).toMatchObject({ account: { id: "lin-qa" }, how: "name", confidence: "likely", basis: "name" });
  });

  it("leaves a person unlinked when nothing matches, or when two Linear accounts fit", async () => {
    const twins = [...LINEAR, { id: "lin-dev-2", name: "Backend Dev", email: "dev2@example.com", avatarUrl: null }];
    const { deps, bucket } = team({ org: { linear: twins }, person: { ...who(DEV), name: "Backend Dev", publicEmail: null, verifiedEmails: [] } });
    await refreshMembers(deps);
    await signIn(deps);
    expect(email(bucket.saved, DEV.id)).toBeNull();
    const answer = bodyOf(await call(deps, "GET", "/api/settings/team", OWNER)) as unknown as TeamData;
    const dev = answer.people.find((one) => one.login === DEV.login);
    expect(dev?.unlinked).toEqual({ why: "two-fit", by: null, dropped: null });
    expect(answer.people.find((one) => one.login === OWNER.login)?.unlinked).toEqual({ why: "no-match", by: null, dropped: null });
  });

  it("refuses a member on every way of changing a link, their own included, and changes nothing", async () => {
    const { deps, bucket } = team();
    await refreshMembers(deps);
    for (const target of [DEV, QA]) {
      for (const body of [{ linear: "lin-dev" }, { linear: null }, { match: true }, { skip: true }]) {
        const answer = await call(deps, "POST", `/api/people/${target.id}/linear`, DEV, body);
        expect([answer.statusCode, bodyOf(answer)]).toEqual([403, { error: "admins only" }]);
      }
    }
    expect(bucket.saved.has(PEOPLE_KEY)).toBe(false);
  });

  it("is an admin's to set for anyone, themselves included, and an admin's choice outlives any later match", async () => {
    const { deps, bucket, clock } = team();
    await refreshMembers(deps);
    const set = await call(deps, "POST", `/api/people/${QA.id}/linear`, OWNER, { linear: "lin-lead" });
    expect(set.statusCode).toBe(200);
    expect(bodyOf(set).person).toMatchObject({ login: QA.login, linear: { how: "admin", by: OWNER.login, account: { id: "lin-lead" } } });
    expect((await call(deps, "POST", `/api/people/${OWNER.id}/linear`, OWNER, { linear: "lin-dev" })).statusCode).toBe(200);

    // QA signs in, and their verified email is QA Tester's: the admin's choice stands.
    deps.identifyPerson = async () => ({ ...who(QA), name: "QA Tester", verifiedEmails: ["qa@example.com"] });
    await signIn(deps);
    clock.now += 2 * MINUTE;
    await tick(deps);
    expect(email(bucket.saved, QA.id)).toMatchObject({ how: "admin", account: { id: "lin-lead" } });

    // Not linked, set by an admin, outlives a match too.
    await call(deps, "POST", `/api/people/${QA.id}/linear`, OWNER, { linear: null });
    clock.now += 2 * MINUTE;
    await tick(deps);
    expect(email(bucket.saved, QA.id)).toBeNull();
    const team1 = bodyOf(await call(deps, "GET", "/api/settings/team", OWNER)) as unknown as TeamData;
    expect(team1.people.find((one) => one.login === QA.login)?.unlinked).toEqual({ why: "admin", by: OWNER.login, dropped: null });

    // Given back to the matching: matched at once.
    const back = await call(deps, "POST", `/api/people/${QA.id}/linear`, OWNER, { match: true });
    expect(bodyOf(back).person).toMatchObject({ linear: { how: "email", confidence: "sure", account: { id: "lin-qa" } } });
  });

  it("never links one Linear account to two people", async () => {
    const { deps, bucket } = team();
    await refreshMembers(deps);
    await call(deps, "POST", `/api/people/${DEV.id}/linear`, OWNER, { linear: "lin-dev" });
    const taken = await call(deps, "POST", `/api/people/${QA.id}/linear`, OWNER, { linear: "lin-dev" });
    expect([taken.statusCode, bodyOf(taken)]).toEqual([409, { error: "Linear account taken" }]);
    const unknown = await call(deps, "POST", `/api/people/${QA.id}/linear`, OWNER, { linear: "lin-gone" });
    expect(bodyOf(unknown)).toEqual({ error: "no such Linear account" });
    const nobody = await call(deps, "POST", "/api/people/999/linear", OWNER, { linear: "lin-lead" });
    expect([nobody.statusCode, bodyOf(nobody)]).toEqual([404, { error: "no such person" }]);

    // QA's verified email is Backend Dev's, which an admin gave DEV: QA stays unlinked, and why says so.
    deps.identifyPerson = async () => ({ ...who(QA), verifiedEmails: ["dev@example.com"] });
    await signIn(deps);
    expect(email(bucket.saved, QA.id)).toBeNull();
    const answer = bodyOf(await call(deps, "GET", "/api/settings/team", OWNER)) as unknown as TeamData;
    expect(answer.people.find((one) => one.login === QA.login)?.unlinked?.why).toBe("taken");
    const held = Object.values(people(bucket.saved)).flatMap((one) => (one.linear ? [one.linear.account.id] : []));
    expect(held).toEqual([...new Set(held)]);
  });

  it("checks each person's own pick from before again: kept when the matching agrees, taken off and shown when not", async () => {
    const { deps, bucket } = team();
    const pick = (id: string, name: string) => ({ account: { id, name, email: null, avatarUrl: null }, how: "self" as const, by: null, at: new Date(NOW - 86_400_000).toISOString() });
    bucket.saved.set(PEOPLE_KEY, {
      v: 1,
      people: {
        // Their name is Backend Dev's in Linear: confirmed.
        [DEV.id]: { login: DEV.login, name: "Dev Backend", avatarUrl: null, linear: pick("lin-dev", "Backend Dev"), linearSkipped: false, lastSignedInAt: null },
        // They picked Lead, which nothing they have says: taken off.
        [QA.id]: { login: QA.login, name: null, avatarUrl: null, linear: pick("lin-lead", "Lead"), linearSkipped: false, lastSignedInAt: null },
        // Matched by email before matching was scored, not signed in since: as it was.
        [OWNER.id]: { login: OWNER.login, name: null, avatarUrl: null, linear: { ...pick("lin-qa", "QA Tester"), how: "email" }, linearSkipped: false, lastSignedInAt: null },
      },
    });
    await refreshMembers(deps);
    await tick(deps);
    const kept = people(bucket.saved);
    expect(kept[String(DEV.id)]?.linear).toMatchObject({ account: { id: "lin-dev" }, how: "name", confidence: "likely", confirmedPick: new Date(NOW).toISOString() });
    expect(kept[String(QA.id)]?.linear).toBeNull();
    expect(kept[String(QA.id)]?.dropped).toMatchObject({ account: { id: "lin-lead" }, was: "pick" });
    expect(kept[String(OWNER.id)]?.linear).toMatchObject({ how: "email", account: { id: "lin-qa" } });

    const answer = bodyOf(await call(deps, "GET", "/api/settings/team", OWNER)) as unknown as TeamData;
    expect(answer.people.find((one) => one.login === QA.login)?.unlinked).toMatchObject({ why: "no-match", dropped: { account: { id: "lin-lead" }, was: "pick" } });
  });

  it("takes a match off when it no longer holds, and shows admins it was", async () => {
    const { deps, bucket, org, clock } = team({ person: { ...who(DEV), verifiedEmails: ["dev@example.com"] } });
    await signIn(deps);
    expect(email(bucket.saved, DEV.id)).toMatchObject({ account: { id: "lin-dev" }, confidence: "sure" });
    // A second Linear account now has the same email: two fit.
    org.linear = [...LINEAR, { id: "lin-dev-2", name: "Another Dev", email: "dev@example.com", avatarUrl: null }];
    clock.now += 10 * MINUTE;
    await tick(deps);
    expect(email(bucket.saved, DEV.id)).toBeNull();
    const answer = bodyOf(await call(deps, "GET", "/api/settings/team", OWNER)) as unknown as TeamData;
    expect(answer.people.find((one) => one.login === DEV.login)?.unlinked).toMatchObject({ why: "two-fit", dropped: { account: { id: "lin-dev" }, was: "match" } });
  });

  it("loses neither of two links saved at once", async () => {
    const { deps, bucket } = team();
    await refreshMembers(deps);
    await Promise.all([
      call(deps, "POST", `/api/people/${DEV.id}/linear`, OWNER, { linear: "lin-dev" }),
      call(deps, "POST", `/api/people/${QA.id}/linear`, OWNER, { linear: "lin-qa" }),
    ]);
    const kept = people(bucket.saved);
    expect([kept["12"]?.linear?.account.id, kept["13"]?.linear?.account.id]).toEqual(["lin-dev", "lin-qa"]);
  });

  it("tells an admin's Home how many others are unlinked, and a member's nothing", async () => {
    const { deps, bucket } = team();
    await refreshMembers(deps);
    const signedIn = (login: string) => ({ login, name: null, avatarUrl: null, linear: null, lastSignedInAt: new Date(NOW).toISOString() });
    bucket.saved.set(PEOPLE_KEY, { v: 1, people: { [DEV.id]: signedIn(DEV.login), [QA.id]: signedIn(QA.login), [OWNER.id]: signedIn(OWNER.login) } });
    expect(bodyOf(await call(deps, "GET", "/api/home", OWNER)).unlinked).toBe(2);
    expect(bodyOf(await call(deps, "GET", "/api/home", DEV)).unlinked).toBeUndefined();
  });
});

describe("Settings, Team", () => {
  it("lists the accounts set at install and the organization's members, admins first", async () => {
    const { deps } = team();
    await refreshMembers(deps);
    const answer = bodyOf(await call(deps, "GET", "/api/settings/team", OWNER)) as unknown as TeamData;
    expect(answer.members).toEqual({ state: "granted" });
    expect(answer.readAt).toBe(new Date(NOW).toISOString());
    expect(answer.people.map((one) => [one.login, one.role, one.setAtInstall])).toEqual([
      ["#4242", "admin", true],
      ["org-owner", "admin", false],
      ["backend-dev", "member", false],
      ["qa-tester", "member", false],
    ]);
    expect(answer.linear.people?.map((one) => one.id)).toEqual(["lin-dev", "lin-qa", "lin-lead"]);
  });

  it("says once when the App cannot read people's verified emails, and where its owner adds it", async () => {
    const access = { ...madeUpOrg().access!, asksEmails: false };
    const { deps } = team({ org: { access }, person: { ...who(DEV), publicEmail: null, verifiedEmails: null } });
    await refreshMembers(deps);
    expect((bodyOf(await call(deps, "GET", "/api/settings/team", OWNER)) as unknown as TeamData).emails).toEqual({ state: "not-asked", url: access.permissionsUrl });
    // A sign-in that read them settles it, whatever GitHub's list of the App's permissions says.
    deps.identifyPerson = async () => ({ ...who(DEV), verifiedEmails: [] });
    await signIn(deps);
    expect((bodyOf(await call(deps, "GET", "/api/settings/team", OWNER)) as unknown as TeamData).emails).toEqual({ state: "granted" });
  });

  it("says where an owner adds the Members permission when the App does not ask for it", async () => {
    const access = { ...madeUpOrg().access!, members: false, asksMembers: false };
    const { deps } = team({ org: { access } });
    const answer = bodyOf(await call(deps, "GET", "/api/settings/team", FIXED)) as unknown as TeamData;
    expect(answer.members).toEqual({ state: "not-asked", url: access.permissionsUrl });
    expect(answer.people.map((one) => one.login)).toEqual(["#4242"]);
  });
});
