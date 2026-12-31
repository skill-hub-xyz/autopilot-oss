/**
 * Made-up answers for the team: who may sign in, their roles, their Linear accounts.
 * Every person, email and address is invented; addresses are on example.com.
 *
 * Seven people in example-org, two of them admins; eight people in the Linear team. Autopilot
 * matched most Linear accounts by itself: sample-approver and sample-dev by a verified email
 * (sure), sample-lead by name (likely, which also confirmed their own pick from before),
 * mobile-dev by a public email; an admin set backend-dev's. qa-tester has never signed in and
 * nothing matches them; web-dev's own pick from before did not match, so it was taken off and
 * admins see it. Cases, by `?sample=`:
 * - (none): the signed-in person is sample-approver, an admin, and Settings has Team. Home says
 *   one person has no Linear account linked.
 * - `member`: signed in as sample-dev, a member: Settings is only their own account.
 * - `unlinked`: signed in as web-dev, a member with no Linear account linked: their own tickets
 *   cannot be told, so the lists show only the unassigned ones, and say why (mine.ts).
 * - `no-emails`: the App cannot read people's verified emails: Team says so in one line.
 * - `approve`: the App asks to see the organization's members and the organization has not
 *   approved it: only the accounts set at install sign in, and Team says what to press.
 * - `permission`: the App does not ask for it at all.
 * - `linear-down`: Linear could not be read, so no Linear account can be changed now.
 * - `refused`: sample-guest signed in, and is not in example-org.
 * - `refused-install`: sample-guest signed in while only the accounts set at install come in.
 *
 * Each person's own Claude token (Team, step 3): sample-dev has their own (a Claude plan), proven in
 * a worker, and so does backend-dev (an API key);
 * sample-approver has none, and the shared token in Settings, Connectors is theirs (set at install),
 * so their runs use it. By `?sample=`:
 * - `no-token`: signed in as mobile-dev, a member with no token of their own: their ticket ENG-936
 *   waits for it ("Needs a Claude token", home.ts), Home welcomes them with the steps and the field,
 *   and Settings offers to add it too. Adding one starts it a moment later, and Home's card becomes
 *   one line that it is set; Dismiss leaves one quiet line while there is none.
 * - `no-permission`: the install's AWS role may not keep personal tokens yet: Your account says so.
 *
 * Autopilot acting as each person (Your account's last card): everyone is connected since their
 * last sign-in, checked a few minutes ago. Disconnect, or signing out, drops it until the next
 * sign-in. By `?sample=`:
 * - `github-off`: not connected (signed out since, or Disconnect): one line and Sign in again.
 * - `github-again`: the permission Autopilot held is no longer taken: Sign in again.
 *
 * Each person's numbers (Team, step 4), for the admin's Team tab, from the other sample pages so
 * they agree: sample-approver on the shared token, sample-dev on their own Claude plan, backend-dev
 * on their own API key, mobile-dev with none. The person dropdown lists everyone (GET /api/people).
 */
import { GITHUB_DISCONNECTED_SAID, GITHUB_DISCONNECT_PATH, TOKEN_WELCOME_DISMISS_PATH } from "@autopilot/core/screens";
import type {
  AccountData,
  LinearLink,
  LinearPerson,
  MembersAccess,
  NoAccessAnswer,
  OwnClaudeToken,
  PeopleList,
  PersonNumbers,
  Role,
  Session,
  TeamData,
  TeamPerson,
  TokenWelcome,
  Unlinked,
} from "../api/types";
import type { TeamLink } from "@autopilot/core/screens";
import { sampleRunsWeek } from "./insights";
import { sampleOpenTickets } from "./mine";
import type { SampleAnswer, SampleRoute } from "./registry";
import { samplePlanNumbers } from "./usage";

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
const ago = (ms: number) => new Date(Date.now() - ms).toISOString();

const ORG = "example-org";
const LINEAR_TEAM = "ENG";

const linear = (id: string, name: string, email: string | null): LinearPerson => ({ id, name, email, avatarUrl: null });

const LINEAR: readonly LinearPerson[] = [
  linear("lin-approver", "Sample Approver", "approver@example.com"),
  linear("lin-backend", "Backend Dev", "backend@example.com"),
  linear("lin-mobile", "Mobile Dev", "mobile@example.com"),
  linear("lin-pm", "Product Manager", "pm@example.com"),
  linear("lin-qa", "QA Tester", null),
  linear("lin-dev", "Sample Dev", "dev@example.com"),
  linear("lin-lead", "Sample Lead", "lead@example.com"),
  linear("lin-web", "Web Dev", "web@example.com"),
];

const linearOf = (id: string) => LINEAR.find((one) => one.id === id)!;

/** What the matching finds for each person, by login: what "Let Autopilot match" gives back. */
const MATCHED: Readonly<Record<string, Pick<LinearLink, "how" | "confidence" | "basis"> & { id: string }>> = {
  "sample-approver": { id: "lin-approver", how: "email", confidence: "sure", basis: "verified-email" },
  "sample-lead": { id: "lin-lead", how: "name", confidence: "likely", basis: "name" },
  "mobile-dev": { id: "lin-mobile", how: "email", confidence: "likely", basis: "public-email" },
  "sample-dev": { id: "lin-dev", how: "email", confidence: "sure", basis: "verified-email" },
};

/** A match, as the server keeps it. */
function matched(login: string, at: string): LinearLink {
  const { id, ...how } = MATCHED[login]!;
  return { account: linearOf(id), by: null, at, ...how };
}

const NO_MATCH: Unlinked = { why: "no-match", by: null, dropped: null };

/** The people as the server has them now; a link changed here is kept until the page reloads. */
function startingPeople(): TeamPerson[] {
  const person = (over: Partial<TeamPerson> & Pick<TeamPerson, "id" | "login">): TeamPerson => ({
    name: null,
    avatarUrl: null,
    role: "member",
    setAtInstall: false,
    linear: null,
    lastSignedInAt: null,
    ...over,
  });
  return [
    person({
      id: 9100001,
      login: "sample-approver",
      name: "Sample Approver",
      role: "admin",
      setAtInstall: true,
      linear: matched("sample-approver", ago(12 * DAY)),
      lastSignedInAt: ago(2 * MINUTE),
    }),
    person({
      id: 9100002,
      login: "sample-lead",
      name: "Lead Sample",
      role: "admin",
      linear: { ...matched("sample-lead", ago(9 * DAY)), confirmedPick: ago(20 * MINUTE) },
      lastSignedInAt: ago(3 * HOUR),
    }),
    person({
      id: 9100003,
      login: "backend-dev",
      linear: { account: linearOf("lin-backend"), how: "admin", by: "sample-approver", at: ago(6 * DAY) },
      lastSignedInAt: ago(26 * HOUR),
    }),
    person({
      id: 9100004,
      login: "mobile-dev",
      name: "Mobile Dev",
      linear: matched("mobile-dev", ago(4 * DAY)),
      lastSignedInAt: ago(2 * DAY),
    }),
    person({ id: 9100005, login: "qa-tester", name: "QA Tester", unlinked: NO_MATCH }),
    person({
      id: 9100006,
      login: "sample-dev",
      name: "Sample Dev",
      linear: matched("sample-dev", ago(8 * DAY)),
      lastSignedInAt: ago(40 * MINUTE),
    }),
    person({
      id: 9100007,
      login: "web-dev",
      unlinked: { why: "no-match", by: null, dropped: { account: linearOf("lin-web"), was: "pick", at: ago(20 * MINUTE) } },
      lastSignedInAt: ago(5 * DAY),
    }),
  ];
}

let people: TeamPerson[] | null = null;
const peopleNow = () => (people ??= startingPeople());

/** Who the case signs in as. */
/** The role of whoever the sample has signed in. */
export const sampleRole = (scenario: string | null): Role =>
  scenario === "member" || scenario === "unlinked" || scenario === "no-token" ? "member" : "admin";

function signedInAs(scenario: string | null): string {
  if (scenario === "member") return "sample-dev";
  if (scenario === "unlinked") return "web-dev";
  if (scenario === "no-token") return "mobile-dev";
  return "sample-approver";
}

/** The Linear account the signed-in person has linked, as it stands now; null with none. */
export function sampleLinkedLinear(scenario: string | null): string | null {
  return peopleNow().find((one) => one.login === signedInAs(scenario))?.linear?.account.id ?? null;
}

/** One person's linked Linear account, by their id. Undefined: no such person. */
export function samplePersonLinear(id: number): string | null | undefined {
  const person = peopleNow().find((one) => one.id === id);
  return person === undefined ? undefined : (person.linear?.account.id ?? null);
}

/** The team as the person dropdown lists them (GET /api/people): admins first, then by login. */
export function samplePeople(): PeopleList {
  return { people: peopleNow().map((one) => ({ id: one.id, login: one.login, name: one.name, role: one.role })) };
}

/** The team as the one rule reads it (core's whose.ts): each person's id, login, name and linked Linear account. */
export const sampleTeamLinks = (): TeamLink[] => peopleNow().map((one) => ({ id: one.id, login: one.login, name: one.name, linear: one.linear?.account.id ?? null }));

/** A sample person's id and login, by login. */
export const sampleIdOf = (login: string): number | null => peopleNow().find((one) => one.login === login)?.id ?? null;
export const sampleLoginOf = (id: number): string | null => peopleNow().find((one) => one.id === id)?.login ?? null;
export const sampleNameOf = (id: number): string | null => peopleNow().find((one) => one.id === id)?.name ?? null;
/** Who the sample signs in as, by `?sample=`. */
export const sampleSignedInAs = (scenario: string | null): string => signedInAs(scenario);

/** For an admin's Home: how many others who have signed in have no Linear account linked. */
export function sampleUnlinked(scenario: string | null): number | undefined {
  if (sampleRole(scenario) !== "admin") return undefined;
  const me = signedInAs(scenario);
  return peopleNow().filter((one) => one.login !== me && one.lastSignedInAt !== null && one.linear === null).length;
}

/** A Linear person's name, as the team's Linear has it. */
export const sampleLinearName = (id: string): string => LINEAR.find((one) => one.id === id)?.name ?? "someone else";

/** Without the Members permission, only the accounts set at install are let in, and listed. */
const installOnly = (scenario: string | null) => scenario === "approve" || scenario === "permission";

function membersOf(scenario: string | null): MembersAccess {
  if (scenario === "approve") return { state: "not-approved", url: "https://example.com/github/organizations/example-org/settings/installations/1" };
  if (scenario === "permission") return { state: "not-asked", url: "https://example.com/github/settings/apps/autopilot/permissions" };
  return { state: "granted" };
}

const choices = (scenario: string | null) => ({ team: LINEAR_TEAM, people: scenario === "linear-down" ? null : [...LINEAR] });

/** Admins first, then by login. */
const inOrder = (list: readonly TeamPerson[]) =>
  [...list].sort((a, b) => (a.role === b.role ? a.login.localeCompare(b.login) : a.role === "admin" ? -1 : 1));

/** GET /api/session and POST /auth/session: who the case signs in as, or why they may not. */
export function sampleSession(scenario: string | null): { status: number; body: Session | NoAccessAnswer } {
  if (scenario === "refused" || scenario === "refused-install") {
    const body: NoAccessAnswer = { error: "no access", login: "sample-guest", org: ORG, why: scenario === "refused" ? "not-member" : "install-only" };
    return { status: 403, body };
  }
  const me = peopleNow().find((one) => one.login === signedInAs(scenario))!;
  // Straight in: nobody is asked which Linear account is theirs.
  return { status: 200, body: { login: me.login, name: me.name, avatarUrl: me.avatarUrl, role: me.role } };
}

/** Each person's numbers, for an admin (Team, step 4), from the other sample pages so they agree. */
function numbersOf(people: readonly TeamPerson[]): Record<string, PersonNumbers> {
  return Object.fromEntries(
    people.map((one) => [
      String(one.id),
      { ...samplePlanNumbers(one.login), openTickets: sampleOpenTickets(one.linear?.account.id ?? null), runsWeek: sampleRunsWeek(one.login) },
    ]),
  );
}

function team(scenario: string | null): TeamData {
  const everyone = peopleNow();
  const shown = inOrder(installOnly(scenario) ? everyone.filter((one) => one.setAtInstall) : everyone);
  return {
    org: ORG,
    rolesUrl: "https://example.com/github/orgs/example-org/people",
    members: membersOf(scenario),
    people: shown,
    readAt: installOnly(scenario) ? null : ago(40_000),
    linear: choices(scenario),
    numbers: numbersOf(shown),
    emails: scenario === "no-emails" ? { state: "not-asked", url: "https://example.com/github/settings/apps/autopilot/permissions" } : { state: "granted" },
    generatedAt: new Date().toISOString(),
  };
}

/** Each person's own Claude token, by login, as the server keeps what may be shown of it: never a value. */
const startingTokens = (): Record<string, OwnClaudeToken> => ({
  "backend-dev": {
    state: "set",
    last4: "m4Rt",
    changedAt: ago(10 * DAY),
    kind: "api_key",
    proof: "proven",
    test: { state: "passed", at: ago(10 * DAY - 4 * MINUTE), detail: null },
    without: "waits",
    canSave: "yes",
  },
  "sample-dev": {
    state: "set",
    last4: "Xy7Q",
    changedAt: ago(3 * DAY),
    kind: "subscription",
    proof: "proven",
    test: { state: "passed", at: ago(3 * DAY - 5 * MINUTE), detail: null },
    without: "waits",
    canSave: "yes",
  },
});

let tokens: Record<string, OwnClaudeToken> | null = null;
const tokensNow = () => (tokens ??= startingTokens());

/** When the sample's no-token person added theirs: their waiting ticket starts a moment later (home.ts). */
let tokenAddedAt: number | null = null;

/** Whether mobile-dev's waiting ticket still waits for their token. */
export const sampleWaitsForToken = (): boolean => tokenAddedAt === null || Date.now() - tokenAddedAt < 3_000;

/** The signed-in person's own token: the shared one is sample-approver's, set at install. */
function ownToken(scenario: string | null): OwnClaudeToken {
  const login = signedInAs(scenario);
  const canSave = scenario === "no-permission" ? "no-permission" : "yes";
  const without = login === "sample-approver" || canSave !== "yes" ? "shared" : "waits";
  const kept = tokensNow()[login];
  if (kept) return { ...kept, without, canSave };
  return { state: "not-set", last4: null, changedAt: null, kind: null, proof: null, test: null, without, canSave };
}

/** Who dismissed Home's welcome for their own token, by login, while this page has been open. */
const welcomeDismissed = new Set<string>();

/**
 * Home's welcome for the signed-in person's own token, as the server says it: the card while
 * their runs wait for one, the line that it is set the day they saved it, the quiet line once
 * dismissed with none. Nothing for sample-approver, whose runs use the shared token.
 */
export function sampleTokenWelcome(scenario: string | null): TokenWelcome | undefined {
  const token = ownToken(scenario);
  if (token.canSave !== "yes" || token.without !== "waits") return undefined;
  const dismissed = welcomeDismissed.has(signedInAs(scenario));
  if (token.state === "set") {
    const saved = token.changedAt === null ? 0 : Date.parse(token.changedAt);
    return !dismissed && Date.now() - saved < DAY ? { show: "saved", token } : undefined;
  }
  return { show: dismissed ? "line" : "card", token };
}

/** Who pressed Disconnect, or signed out, by login, while this page has been open. */
const disconnected = new Set<string>();

/** A sample sign-in keeps the person's permission again; a sign-out drops it, as the server does. */
export function sampleActsAsKept(scenario: string | null, kept: boolean): void {
  if (kept) disconnected.delete(signedInAs(scenario));
  else disconnected.add(signedInAs(scenario));
}

/** Whether Autopilot can act as the signed-in person on the code host now, as the Reviews card hears it. */
export function sampleActsAs(scenario: string | null): "ok" | "not_connected" | "sign_in_again" {
  const github = githubOf(scenario);
  if (github.canKeep !== "yes" || github.state === "not-connected") return "not_connected";
  return github.state === "sign-in-again" ? "sign_in_again" : "ok";
}

/** Whether Autopilot acts as the signed-in person, as the server says it. */
function githubOf(scenario: string | null): NonNullable<AccountData["github"]> {
  const login = signedInAs(scenario);
  const canKeep = scenario === "no-permission" ? "no-permission" : "yes";
  if (scenario === "github-again") return { state: "sign-in-again", login, since: ago(2 * HOUR), check: { at: ago(9 * DAY), ok: true }, canKeep };
  if (scenario === "github-off" || scenario === "no-permission" || disconnected.has(login)) {
    return { state: "not-connected", login: null, since: null, check: null, canKeep };
  }
  return { state: "connected", login, since: ago(3 * DAY), check: { at: ago(4 * MINUTE), ok: true }, canKeep };
}

function account(scenario: string | null): AccountData {
  const everyone = peopleNow();
  // Why someone has no link is an admin's to see, on Team.
  const { unlinked: _why, ...me } = everyone.find((one) => one.login === signedInAs(scenario))!;
  return {
    me,
    org: ORG,
    admins: inOrder(everyone.filter((one) => one.role === "admin")).map(({ login, name }) => ({ login, name })),
    claude: ownToken(scenario),
    github: githubOf(scenario),
    generatedAt: new Date().toISOString(),
  };
}

/** POST /api/settings/account/claude-token and its remove and test, as the server answers them. */
function ownTokenAction(what: "save" | "remove" | "test", body: unknown, scenario: string | null): SampleAnswer {
  const login = signedInAs(scenario);
  if (scenario === "no-permission" && what !== "test") return { status: 409, body: { error: "the install cannot keep personal tokens yet" } };
  const kept = tokensNow();
  if (what === "save") {
    const value = typeof body === "object" && body !== null ? (body as Record<string, unknown>).value : undefined;
    if (typeof value !== "string" || !/^sk-ant-[A-Za-z0-9_-]{20,400}$/.test(value.trim())) return { status: 400, body: { error: "not the right shape" } };
    const token = value.trim();
    kept[login] = {
      state: "set",
      last4: token.slice(-4),
      changedAt: new Date().toISOString(),
      kind: token.startsWith("sk-ant-api") ? "api_key" : "subscription",
      proof: "unproven",
      test: null,
      without: "waits",
      canSave: "yes",
    };
    if (login === "mobile-dev") tokenAddedAt = Date.now();
    return { status: 200, body: { said: "Saved. Your runs use it from now on, and any waiting for it start within a minute. Test it to prove it." } };
  }
  if (what === "remove") {
    delete kept[login];
    return {
      status: 200,
      body: {
        said:
          login === "sample-approver"
            ? "Removed. Your runs use the shared token in Settings, Connectors, which is yours."
            : "Removed. Your next runs wait until you add a token again.",
      },
    };
  }
  const mine = kept[login];
  if (!mine) return { status: 409, body: { error: "no token to test" } };
  kept[login] = { ...mine, test: { state: "passed", at: new Date().toISOString(), detail: null }, proof: "proven" };
  return { status: 200, body: { runId: "a1b2c3d4e5f6" } };
}

/** POST /api/people/:id/linear: an admin's alone, for anyone, as the server answers it. */
function link(id: string, body: unknown, scenario: string | null): SampleAnswer {
  const everyone = peopleNow();
  const me = everyone.find((one) => one.login === signedInAs(scenario))!;
  if (me.role !== "admin") return { status: 403, body: { error: "admins only" } };
  const person = everyone.find((one) => String(one.id) === id);
  if (person === undefined) return { status: 404, body: { error: "no such person" } };
  const sent = typeof body === "object" && body !== null ? (body as Record<string, unknown>) : {};
  const { unlinked: _why, ...rest } = person;
  const at = new Date().toISOString();
  let changed: TeamPerson;
  if (sent.match === true) {
    const found = MATCHED[person.login];
    const free = found !== undefined && !everyone.some((one) => one.id !== person.id && one.linear?.account.id === found.id);
    changed = free ? { ...rest, linear: matched(person.login, at) } : { ...rest, linear: null, unlinked: NO_MATCH };
  } else if (sent.linear === null) {
    changed = { ...rest, linear: null, unlinked: { why: "admin", by: me.login, dropped: null } };
  } else if (typeof sent.linear === "string") {
    const account = LINEAR.find((one) => one.id === sent.linear);
    if (account === undefined) return { status: 409, body: { error: "no such Linear account" } };
    if (everyone.some((one) => one.id !== person.id && one.linear?.account.id === account.id)) {
      return { status: 409, body: { error: "Linear account taken" } };
    }
    changed = { ...rest, linear: { account, how: "admin", by: me.login, at } };
  } else {
    return { status: 400, body: { error: "bad request" } };
  }
  people = everyone.map((one) => (one.id === person.id ? changed : one));
  return { status: 200, body: { ok: true, person: changed } };
}

export const TEAM_SAMPLES: readonly SampleRoute[] = [
  {
    method: "GET",
    path: "/api/settings/team",
    answer: ({ scenario }) =>
      signedInAs(scenario) === "sample-approver" ? { status: 200, body: team(scenario) } : { status: 403, body: { error: "admins only" } },
  },
  { method: "GET", path: "/api/settings/account", answer: ({ scenario }) => ({ status: 200, body: account(scenario) }) },
  { method: "GET", path: "/api/people", answer: () => ({ status: 200, body: samplePeople() }) },
  { method: "POST", path: "/api/people/:id/linear", answer: ({ params, body, scenario }) => link(params.id ?? "", body, scenario) },
  { method: "POST", path: "/api/settings/account/claude-token", answer: ({ body, scenario }) => ownTokenAction("save", body, scenario) },
  { method: "POST", path: "/api/settings/account/claude-token/remove", answer: ({ body, scenario }) => ownTokenAction("remove", body, scenario) },
  { method: "POST", path: "/api/settings/account/claude-token/test", answer: ({ body, scenario }) => ownTokenAction("test", body, scenario) },
  {
    method: "POST",
    path: GITHUB_DISCONNECT_PATH,
    answer: ({ scenario }) => {
      disconnected.add(signedInAs(scenario));
      return { status: 200, body: { said: GITHUB_DISCONNECTED_SAID } };
    },
  },
  {
    method: "POST",
    path: TOKEN_WELCOME_DISMISS_PATH,
    answer: ({ scenario }) => {
      welcomeDismissed.add(signedInAs(scenario));
      return { status: 200, body: { ok: true } };
    },
  },
];
