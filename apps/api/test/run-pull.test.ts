import { describe, expect, it } from "vitest";
import { signRunToken, type CodeClaims, type RunClaims } from "@autopilot/core";
import type { OrgMember } from "@autopilot/connectors/github";
import type { UserGrant } from "@autopilot/connectors/github-user";
import type { FetchLike } from "@autopilot/connectors/http";
import { keepRunStart } from "../src/run-record";
import type { DevelopmentPort } from "../src/web/development/port";
import { ownPullKey, type OwnPull } from "../src/web/development/own-pulls";
import { keepGrant } from "../src/web/team/github-token";
import { refreshMembers } from "../src/web/team/members";
import { BRANCH, ISSUE, NOW, REPO, RUN_KEY, http, httpEvent, madeUpOrg, madeUpTokenSecrets, setup, taggedObjects, teamPortWith, type World } from "./world";

/**
 * POST /runs/pull: a run's pull request, opened by the control function in the name of the run's
 * person where it can, else in the App's, and recorded either way. GitHub, AWS and the people's
 * permissions are made up; every token is an obvious stand-in.
 */

const ORIGIN = "https://autopilot.example.com";
const WEB_ON: World["web"] = { state: "on", config: { origin: ORIGIN, adminIds: [11] } };
const DEV: OrgMember = { id: 12, login: "backend-dev", avatarUrl: null, owner: false };
const RUN = "aaaa11112222";
const ASKED = { title: "ENG-42: Replace manifest placeholders", head: BRANCH, base: "main", body: "## Summary\n\nDone." };
const OPENED_AS_DEV = "https://github.com/acme/site/pull/52";

const claims = (change: Partial<CodeClaims> = {}): RunClaims => ({
  v: 1,
  runId: RUN,
  issueId: ISSUE.id,
  issueKey: "ENG-42",
  repo: REPO,
  branch: BRANCH,
  exp: NOW / 1000 + 600,
  ...change,
});

/** GitHub as the person's own permission reaches it: it opens #52 in their name, unless it refuses. */
function peopleGitHub() {
  const live = new Map<string, number>();
  const asked: string[] = [];
  let made = 0;
  const github = {
    live,
    asked,
    /** Its answer to an opening: a status, or #52. */
    refuse: null as number | null,
    issue(person: number): UserGrant {
      made++;
      const token = `stand-in-access-${made}`;
      live.set(token, person);
      return { accessToken: token, accessExpiresAt: null, refreshToken: null, refreshExpiresAt: null };
    },
    fetch: (async (url, init) => {
      const headers = (init?.headers ?? {}) as Record<string, string>;
      const token = (headers.authorization ?? "").replace(/^Bearer /, "");
      asked.push(`${init?.method ?? "GET"} ${url.replace("https://api.github.com", "")} ${String(init?.body ?? "")}`);
      if (!live.has(token)) return new Response(JSON.stringify({ message: `Bad credentials: ${token}` }), { status: 401 });
      if (github.refuse !== null) return new Response(JSON.stringify({ message: `Refused for ${token}` }), { status: github.refuse });
      if (init?.method === "POST" && url.endsWith("/repos/acme/site/pulls")) {
        return Response.json({ number: 52, html_url: OPENED_AS_DEV }, { status: 201 });
      }
      return new Response(JSON.stringify({ message: "Not Found" }), { status: 404 });
    }) as FetchLike,
  };
  return github;
}

/**
 * A copy of the function whose install keeps people's permission, with run RUN's record naming
 * `owner` as its person. `connect`: DEV's permission is kept.
 */
async function scene(options: { owner?: OrgMember | null; connect?: boolean } = {}) {
  const made = setup({ web: WEB_ON, person: null });
  const writes = taggedObjects();
  made.deps.ui.development = { writes } as unknown as DevelopmentPort;
  const team = taggedObjects();
  const secrets = madeUpTokenSecrets();
  made.deps.ui.team = teamPortWith(team, madeUpOrg({ members: [DEV] }), secrets);
  await refreshMembers(made.deps);
  const github = peopleGitHub();
  made.deps.fetchGitHubAsPerson = github.fetch;
  const grant = github.issue(DEV.id);
  if (options.connect !== false) expect(await keepGrant(made.deps, DEV, grant)).toBe(true);
  const owner = options.owner === undefined ? DEV : options.owner;
  await keepRunStart(made.deps, RUN, {
    ticket: "ENG-42",
    kind: "code",
    repos: [REPO],
    model: null,
    effort: null,
    sentBy: null,
    sentAt: null,
    owner: owner === null ? null : { linear: "linear-dev", person: owner.id, login: owner.login },
  });
  return { ...made, writes, team, secrets, github, grant };
}

const openThePull = (made: { deps: Parameters<typeof http>[1] }, body: unknown = ASKED, token = claims()) =>
  http(httpEvent("POST", "/runs/pull", JSON.stringify(body), { authorization: `Bearer ${signRunToken(token, RUN_KEY)}` }), made.deps);

const recordOf = (made: Awaited<ReturnType<typeof scene>>, number: number) => made.writes.saved.get(ownPullKey("acme", "site", number)!) as OwnPull | undefined;

/** Everything said, noted or kept but the person's own secret. */
const said = (made: Awaited<ReturnType<typeof scene>>, answers: readonly { body: string }[]) =>
  [
    JSON.stringify(answers),
    JSON.stringify(made.deps.recent.list()),
    JSON.stringify([...made.writes.saved.entries()]),
    JSON.stringify([...made.team.saved.entries()]),
    JSON.stringify(made.comments),
    JSON.stringify(made.asked),
  ].join("\n");

describe("a run's pull request, opened by the control function", () => {
  it("is opened in the name of the run's person, recorded, and nothing of their permission is said", async () => {
    const made = await scene();
    const answer = await openThePull(made);
    expect(answer.statusCode).toBe(200);
    expect(JSON.parse(answer.body)).toEqual({ number: 52, url: OPENED_AS_DEV, as: "person" });
    expect(made.github.asked.filter((one) => one.startsWith("POST"))).toEqual([
      `POST /repos/acme/site/pulls ${JSON.stringify({ title: ASKED.title, head: BRANCH, base: "main", body: ASKED.body })}`,
    ]);
    // The App opened nothing.
    expect(made.asked.filter((one) => one.startsWith("github open pull"))).toEqual([]);
    expect(recordOf(made, 52)).toEqual({ v: 1, repo: REPO, number: 52, ticket: "ENG-42", run: RUN, as: { person: DEV.id, login: DEV.login }, at: NOW });
    expect(said(made, [answer])).not.toContain("stand-in-access");
  });

  it("goes by the person whose own Claude token the run uses when its record names no one", async () => {
    const made = await scene({ owner: null });
    const answer = await openThePull(made, ASKED, claims({ person: DEV.id }));
    expect(JSON.parse(answer.body)).toMatchObject({ number: 52, as: "person" });
  });

  it("is opened in the App's name, as before, with no person, and the record says why", async () => {
    const made = await scene({ owner: null });
    const answer = await openThePull(made);
    expect(JSON.parse(answer.body)).toEqual({ number: 1, url: "https://github.com/acme/site/pull/1", as: "app" });
    expect(made.asked.filter((one) => one.startsWith("github open pull"))).toEqual([`github open pull site:${BRANCH} into main with token-write`]);
    expect(made.github.asked).toEqual([]);
    expect(recordOf(made, 1)).toMatchObject({ as: { app: true, why: "no person" } });
  });

  it("is opened in the App's name for each reason Autopilot cannot act as the person", async () => {
    const cases: [string, (made: Awaited<ReturnType<typeof scene>>) => void, boolean, string][] = [
      ["not connected", () => undefined, false, "not_connected"],
      ["no longer taken", (made) => made.github.live.clear(), true, "sign_in_again"],
      ["not let", (made) => (made.github.refuse = 403), true, "no_access"],
      ["failing", (made) => (made.github.refuse = 500), true, "github_failed"],
      [
        "an install that keeps no one's",
        (made) => {
          made.secrets.denied = true;
          made.deps.webMemory.ownTokensAllowed = undefined;
        },
        true,
        "not_connected",
      ],
    ];
    for (const [, change, connect, why] of cases) {
      const made = await scene({ connect });
      change(made);
      const answer = await openThePull(made);
      expect(JSON.parse(answer.body)).toMatchObject({ number: 1, as: "app" });
      expect(made.asked.filter((one) => one.startsWith("github open pull"))).toHaveLength(1);
      expect(recordOf(made, 1)).toMatchObject({ as: { app: true, why } });
      expect(said(made, [answer])).not.toContain("stand-in-access");
    }
  });

  it("gives back the one it opened when asked again, and opens no second", async () => {
    const made = await scene({ owner: null });
    const first = JSON.parse((await openThePull(made)).body) as unknown;
    expect(JSON.parse((await openThePull(made)).body)).toEqual(first);
    expect(made.asked.filter((one) => one.startsWith("github open pull"))).toHaveLength(1);
  });

  it("records one opened in the person's name whose record was not written, and takes no one else's", async () => {
    const made = await scene();
    // Opened in DEV's name a moment ago; its answer and record lost.
    made.world.pulls[52] = { number: 52, url: OPENED_AS_DEV, state: "open", endedAt: null, mergedBy: null, head: { ref: BRANCH, repo: REPO }, author: DEV.login };
    expect(JSON.parse((await openThePull(made)).body)).toEqual({ number: 52, url: OPENED_AS_DEV, as: "person" });
    expect(recordOf(made, 52)).toMatchObject({ as: { person: DEV.id } });
    expect(made.github.asked.filter((one) => one.startsWith("POST"))).toEqual([]);

    const other = await scene();
    other.world.pulls[53] = { number: 53, url: "https://github.com/acme/site/pull/53", state: "open", endedAt: null, mergedBy: null, head: { ref: BRANCH, repo: REPO }, author: "someone-else" };
    const refused = await openThePull(other);
    expect([refused.statusCode, JSON.parse(refused.body)]).toEqual([409, { error: "a pull request Autopilot did not open is open on this branch" }]);
    expect(recordOf(other, 53)).toBeUndefined();
    expect(other.github.asked.filter((one) => one.startsWith("POST"))).toEqual([]);
  });

  it("opens only from the run's own branch, and only for a coding run", async () => {
    const made = await scene();
    const elsewhere = await openThePull(made, { ...ASKED, head: "feature/by-hand" });
    expect([elsewhere.statusCode, JSON.parse(elsewhere.body)]).toEqual([400, { error: "a run opens a pull request only from its own branch" }]);
    const plan = { v: 1, runId: RUN, issueId: ISSUE.id, issueKey: "ENG-42", kind: "plan", exp: NOW / 1000 + 600 } as RunClaims;
    expect((await openThePull(made, ASKED, plan)).statusCode).toBe(403);
    expect(made.github.asked).toEqual([]);
  });
});
