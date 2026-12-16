import { beforeEach, describe, expect, it, vi } from "vitest";
import { SECURITY_SAID, isFindingDetail, isFindingTicketResult, signSession, type SessionClaims } from "@autopilot/core";
import {
  OSV,
  SECURITY_KEYS,
  defaultSettings,
  moveByPerson,
  readReportedFinding,
  readSummaryDoc,
  stateNow,
  type FindingsDoc,
  type KeptFinding,
  type KeptScan,
  type ReportedFinding,
  type SeenRepository,
} from "@autopilot/core/security";
import { secretHash, type MergePass } from "@autopilot/core/security/node";
import type { Deps } from "../src/ports";
import { whyNotStart } from "../src/send";
import type { TicketMaker } from "../src/web/ops/port";
import { applyPass, changeFinding, changeRepoSummary } from "../src/web/security/apply";
import { FIX_LOOP_KEY, fixLoopStep, readFixLoopDoc } from "../src/web/security/fix-loop";
import { TICKET_RULE_KEY, readTicketRuleDoc } from "../src/web/security/ticket-rule";
import { ticketText } from "../src/web/security/ticket-text";
import { workableRepo } from "../src/web/security/actions";
import { NOW, http, httpEvent, securityObjects, securityPortWith, setup, type World } from "./world";

/**
 * Tickets from findings, a person's word on a finding, the ticket rule and the fix loop
 * (actions.ts, ticket-rule.ts, fix-loop.ts). Linear and GitHub are stand-ins; the scan that
 * proves a fix is started through launchScan, which has tests of its own, and stands in here.
 */
const scans = vi.hoisted(() => ({ asked: [] as { repo: string; trigger: string; by: string | null }[], answer: null as unknown }));

vi.mock("../src/web/security/scans", async (original) => ({
  ...(await original<typeof import("../src/web/security/scans")>()),
  launchScan: async (_deps: unknown, ask: { repository: { fullName: string }; trigger: string; by: string | null }) => {
    scans.asked.push({ repo: ask.repository.fullName, trigger: ask.trigger, by: ask.by });
    return scans.answer ?? { started: { runId: "feedfacecafe" } };
  },
}));

beforeEach(() => {
  scans.asked.length = 0;
  scans.answer = null;
});

const ORIGIN = "https://autopilot.example.test";
const ADMIN = { id: 4242, login: "octo-cat", name: "Octo Cat", avatarUrl: null };
const WEB_ON: World["web"] = { state: "on", config: { origin: ORIGIN, adminIds: [4242] } };
const RUN_KEY = "k".repeat(40);
const AT = new Date(NOW).toISOString();
const DAY = 86_400_000;
const COMMIT_1 = "1".repeat(40);
const COMMIT_2 = "2".repeat(40);

const sessionFor = (change: Partial<SessionClaims> = {}) =>
  signSession({ v: 1, ...ADMIN, exp: NOW / 1000 + 365 * 86_400, ...change }, RUN_KEY);
const asApp = (method: string, path: string, body = "") =>
  httpEvent(method, path, body, {
    origin: ORIGIN,
    authorization: `Bearer ${sessionFor()}`,
    ...(body ? { "content-type": "application/json" } : {}),
  });
const bodyOf = (response: { body: string }) => JSON.parse(response.body) as Record<string, unknown>;

/** A repository Autopilot works on, and one it does not. */
const WEB_ID = 5001;
const WEB_REPO = "acme/site";
const SHOP_ID = 4711;
const SHOP = "acme/shop";

const seen = (id: number, fullName: string): SeenRepository => {
  const [owner = "", name = ""] = fullName.split("/");
  return { id, owner, name, fullName, defaultBranch: "main", private: true, archived: false, installationId: 9, language: null, pushedAt: AT };
};

/** Linear's tickets, made once per id as linear-write makes them. `fail` breaks the next call. */
function fakeLinear() {
  const made = new Map<string, { key: string; url: string; title: string; description: string }>();
  const state = { fail: null as "before" | "after" | null, calls: 0, during: null as null | (() => Promise<void>) };
  let next = 700;
  const maker: TicketMaker = {
    create: async ({ id, title, description }) => {
      state.calls += 1;
      await new Promise((resolve) => setTimeout(resolve, 1));
      if (state.during) {
        const run = state.during;
        state.during = null;
        await run();
      }
      if (state.fail === "before") {
        state.fail = null;
        throw new Error("Linear answered 500");
      }
      let ticket = made.get(id);
      const isNew = ticket === undefined;
      if (!ticket) {
        const key = `ENG-${next++}`;
        ticket = { key, url: `https://linear.app/acme/issue/${key}`, title, description };
        made.set(id, ticket);
      }
      // Made in Linear, and the answer was lost on the way back.
      if (state.fail === "after") {
        state.fail = null;
        throw new Error("socket hang up");
      }
      return { key: ticket.key, url: ticket.url, made: isNew };
    },
  };
  return { maker, made, state };
}

function secured(change: Partial<World> = {}) {
  const made = setup({ web: WEB_ON, ...change });
  const objects = securityObjects();
  made.deps.ui.security = securityPortWith(objects, [seen(WEB_ID, WEB_REPO), seen(SHOP_ID, SHOP)]);
  const linear = fakeLinear();
  const ops = made.deps.ui.ops;
  made.deps.ui.ops = new Proxy(ops, { get: (target, name) => (name === "tickets" ? linear.maker : Reflect.get(target, name)) });
  made.deps.webMemory.callbackBase = "https://abc123.lambda-url.us-east-1.on.aws";
  // The ticket as Linear has it when the Send sheet reads it: open, with no label yet.
  made.world.issue = { ...made.world.issue!, id: "linear-ticket", identifier: "ENG-700", labels: [] };
  let now = NOW;
  made.deps.now = () => now;
  const later = (ms: number) => {
    now += ms;
  };
  return { ...made, objects, saved: objects.saved, linear, later };
}

const reported = (value: Record<string, unknown>): ReportedFinding => {
  const finding = readReportedFinding(value);
  if (typeof finding === "string") throw new Error(finding);
  return finding;
};

/** A vulnerable package. Two of them in one file share a fix. */
const vulnerable = (id: string, name = "lodash", fixedIn = "4.17.21", score = 9.8): ReportedFinding =>
  reported({
    kind: "dependency",
    severity: "low",
    title: `A vulnerability in ${name}`,
    detail: `Versions of ${name} before ${fixedIn} are affected.`,
    place: { path: "package-lock.json", line: 812, commit: COMMIT_1, note: `${name} 4.17.15 is locked here.` },
    vulnerability: {
      id,
      aliases: [],
      cvss: [{ score, vector: "CVSS:3.1/AV:N/AC:L/PR:N/UI:N/S:U/C:H/I:H/A:H", version: "3.1", by: "nvd" }],
      exploited: false,
      package: { ecosystem: "npm", name },
      versions: ["4.17.15"],
      fixedIn,
    },
    anchor: "",
    source: { key: OSV, ref: id, url: null },
  });

const SECRET_VALUE = "AKIAIOSFODNN7EXAMPLE";
const leakedKey = (): ReportedFinding =>
  reported({
    kind: "secret",
    severity: "high",
    title: "AWS access key found in config",
    detail: "An AWS access key is in the code.",
    place: { path: "config/aws.ts", line: 3, commit: COMMIT_1 },
    rule: { id: "aws-access-token", name: "AWS access key", url: null },
    anchor: secretHash("ab".repeat(32), SECRET_VALUE),
    source: { key: "gitleaks", ref: "aws-access-token" },
  });

const pass = (repoId: number, repo: string, findings: ReportedFinding[], change: Partial<MergePass> = {}): MergePass => ({
  repoId,
  repo,
  at: AT,
  commit: COMMIT_1,
  scan: "0123456789ab",
  speaksFor: [OSV, "gitleaks"],
  findings,
  ...change,
});

const findingsIn = (saved: Map<string, unknown>, repoId: number) => (saved.get(SECURITY_KEYS.findings(repoId)) as FindingsDoc).findings;
const byTitle = (saved: Map<string, unknown>, repoId: number, id: string): KeptFinding =>
  findingsIn(saved, repoId).find((finding) => finding.vulnerability?.id === id || finding.title.includes(id))!;

const ticketCall = (deps: Deps, id: string, start: boolean) =>
  http(asApp("POST", `/api/security/findings/${id}/ticket`, JSON.stringify({ start })), deps);
const stateCall = (deps: Deps, id: string, body: unknown) =>
  http(asApp("POST", `/api/security/findings/${id}/state`, JSON.stringify(body)), deps);

describe("A ticket from a finding", () => {
  it("is made once for the fix, with a description to act on, and every finding of that fix gets it", async () => {
    const { deps, saved, linear } = secured();
    await applyPass(deps, pass(SHOP_ID, SHOP, [vulnerable("CVE-2021-23337"), vulnerable("CVE-2020-8203")]));
    const first = byTitle(saved, SHOP_ID, "CVE-2021-23337");

    const response = await ticketCall(deps, first.id, false);
    expect(response.statusCode).toBe(200);
    const body = bodyOf(response);
    expect(isFindingTicketResult(body)).toBe(true);
    expect(body).toMatchObject({ started: false, notStarted: null, finding: { state: "ticket", ticket: { key: "ENG-700" } } });

    expect(linear.made.size).toBe(1);
    const [ticket] = [...linear.made.values()];
    expect(ticket!.title).toBe("Upgrade lodash to 4.17.21 in package-lock.json (CVE-2020-8203, CVE-2021-23337)");
    for (const part of ["## What it is", "## Where", "## Why it matters here", "## How to fix it", "## How the fix is proven", "## Acceptance criteria"]) {
      expect(ticket!.description).toContain(part);
    }
    expect(ticket!.description).toContain("`package-lock.json`, line 812");
    expect(ticket!.description).toContain(`${ORIGIN}/security/findings/${first.id}`);

    // Both findings of the one upgrade have the ticket; asking for the other names it as had.
    const kept = findingsIn(saved, SHOP_ID);
    expect(kept.map((finding) => finding.ticket?.key)).toEqual(["ENG-700", "ENG-700"]);
    expect(kept.map((finding) => finding.state)).toEqual(["ticket", "ticket"]);
    const other = kept.find((finding) => finding.id !== first.id)!;
    const again = await ticketCall(deps, other.id, false);
    expect(again.statusCode).toBe(409);
    expect(bodyOf(again)).toEqual({ error: SECURITY_SAID.hasTicket });
    expect(linear.state.calls).toBe(1);
  });

  it("asked for twice at the same moment makes one ticket, and both are told so", async () => {
    const { deps, saved, linear } = secured();
    await applyPass(deps, pass(SHOP_ID, SHOP, [vulnerable("CVE-2021-23337"), vulnerable("CVE-2020-8203")]));
    const [a, b] = findingsIn(saved, SHOP_ID);
    const answers = await Promise.all([ticketCall(deps, a!.id, false), ticketCall(deps, a!.id, false), ticketCall(deps, b!.id, false)]);
    expect(answers.map((answer) => answer.statusCode)).toEqual([200, 200, 200]);
    expect(linear.made.size).toBe(1);
    expect(new Set(findingsIn(saved, SHOP_ID).map((finding) => finding.ticket?.id)).size).toBe(1);
  });

  it("when Linear fails half way keeps nothing, and asking again names the ticket Linear made", async () => {
    const { deps, saved, linear } = secured();
    await applyPass(deps, pass(SHOP_ID, SHOP, [vulnerable("CVE-2021-23337")]));
    const [finding] = findingsIn(saved, SHOP_ID);

    linear.state.fail = "before";
    const refused = await ticketCall(deps, finding!.id, false);
    expect(refused.statusCode).toBe(502);
    expect(bodyOf(refused)).toMatchObject({ error: "upstream", connector: "Linear" });
    expect(findingsIn(saved, SHOP_ID)[0]!.ticket).toBeNull();

    linear.state.fail = "after";
    expect((await ticketCall(deps, finding!.id, false)).statusCode).toBe(502);
    expect(findingsIn(saved, SHOP_ID)[0]!.ticket).toBeNull();
    expect(linear.made.size).toBe(1);

    const made = await ticketCall(deps, finding!.id, false);
    expect(made.statusCode).toBe(200);
    expect(linear.made.size).toBe(1);
    expect(findingsIn(saved, SHOP_ID)[0]!.ticket?.key).toBe("ENG-700");
  });

  it("is not kept on a finding that a person set aside meanwhile, and the same ticket comes back once it is reopened", async () => {
    const { deps, saved, linear } = secured();
    await applyPass(deps, pass(SHOP_ID, SHOP, [vulnerable("CVE-2021-23337")]));
    const [finding] = findingsIn(saved, SHOP_ID);
    linear.state.during = async () => {
      await changeFinding(deps, finding!.id, (kept, now) => moveByPerson(kept, { state: "dismissed", reason: "Not shipped" }, "someone", now));
    };
    const refused = await ticketCall(deps, finding!.id, false);
    expect(refused.statusCode).toBe(409);
    expect(bodyOf(refused)).toEqual({ error: SECURITY_SAID.notOpen });
    expect(findingsIn(saved, SHOP_ID)[0]).toMatchObject({ state: "dismissed", ticket: null });

    expect((await stateCall(deps, finding!.id, { state: "new" })).statusCode).toBe(200);
    expect((await ticketCall(deps, finding!.id, false)).statusCode).toBe(200);
    expect(linear.made.size).toBe(1);
    expect(findingsIn(saved, SHOP_ID)[0]!.ticket?.key).toBe("ENG-700");
  });

  it("refuses a finding that is not there, has a ticket, or is not open, without asking Linear", async () => {
    const { deps, saved, linear } = secured();
    await applyPass(deps, pass(SHOP_ID, SHOP, [vulnerable("CVE-2021-23337")]));
    const [finding] = findingsIn(saved, SHOP_ID);
    const missing = await ticketCall(deps, `${SHOP_ID}-${"f".repeat(20)}`, false);
    expect([missing.statusCode, bodyOf(missing)]).toEqual([404, { error: SECURITY_SAID.noFinding }]);
    expect((await http(asApp("POST", `/api/security/findings/${finding!.id}/ticket`, "{}"), deps)).statusCode).toBe(400);
    await stateCall(deps, finding!.id, { state: "dismissed", reason: "Only in tests" });
    const closed = await ticketCall(deps, finding!.id, false);
    expect([closed.statusCode, bodyOf(closed)]).toEqual([409, { error: SECURITY_SAID.notOpen }]);
    expect(linear.state.calls).toBe(0);
  });

  it("for a repository Autopilot does not work on is made, and the page is told it cannot be started here", async () => {
    const { deps, saved, labelled } = secured();
    await applyPass(deps, pass(SHOP_ID, SHOP, [vulnerable("CVE-2021-23337")]));
    const [finding] = findingsIn(saved, SHOP_ID);
    const response = await ticketCall(deps, finding!.id, true);
    expect(response.statusCode).toBe(200);
    const body = bodyOf(response);
    expect(body.started).toBe(false);
    expect(body.notStarted).toContain(`Autopilot does not work on ${SHOP}`);
    expect((body.finding as { can: { start: boolean } }).can.start).toBe(false);
    expect(labelled).toEqual([]);
    // Nothing to follow: Autopilot opens no pull request there.
    expect(readFixLoopDoc(saved.get(FIX_LOOP_KEY)).watching).toEqual([]);
  });

  it("made and started in a repository Autopilot works on goes the Send sheet's way, and the fix loop follows it", async () => {
    const { deps, saved, labelled, linear } = secured();
    await applyPass(deps, pass(WEB_ID, WEB_REPO, [vulnerable("CVE-2021-23337")]));
    const [finding] = findingsIn(saved, WEB_ID);
    const response = await ticketCall(deps, finding!.id, true);
    expect(bodyOf(response)).toMatchObject({ started: true, notStarted: null, finding: { can: { start: false } } });
    expect(labelled).toEqual(["linear-ticket"]);
    const [ticket] = [...linear.made.values()];
    expect(ticket!.title.startsWith("[FE-web] Upgrade lodash")).toBe(true);
    const kept = findingsIn(saved, WEB_ID)[0]!;
    expect(kept.ticket).toMatchObject({ key: "ENG-700", started: true, by: "octo-cat" });
    expect(kept.history.map((event) => event.text)).toContain("Ticket ENG-700 sent to Autopilot");
    expect(readFixLoopDoc(saved.get(FIX_LOOP_KEY)).watching).toMatchObject([{ repoId: WEB_ID, key: "ENG-700", tries: 0 }]);
  });

  it("whose place on the fix loop's list could not be written is put there when asked for again, or by the next merge", async () => {
    const { deps, saved, objects } = secured();
    await applyPass(deps, pass(WEB_ID, WEB_REPO, [vulnerable("CVE-2021-23337"), vulnerable("CVE-2020-8203", "lodash.merge")]));
    const [first, second] = findingsIn(saved, WEB_ID);
    const put = objects.putJsonIf;
    const failing = (on: boolean) => {
      objects.putJsonIf = on ? async (key, value, condition) => (key === FIX_LOOP_KEY ? null : put(key, value, condition)) : put;
    };
    const watched = () => readFixLoopDoc(saved.get(FIX_LOOP_KEY)).watching.map((one) => one.key).sort();

    // Asked again, by a person or by the rule: the ticket is named, and now followed.
    failing(true);
    expect((await ticketCall(deps, first!.id, false)).statusCode).toBe(200);
    expect(watched()).toEqual([]);
    failing(false);
    const again = await ticketCall(deps, first!.id, false);
    expect([again.statusCode, bodyOf(again)]).toEqual([409, { error: SECURITY_SAID.hasTicket }]);
    expect(watched()).toEqual(["ENG-700"]);

    // Never asked again: the next merge of the repository's findings puts it there.
    failing(true);
    expect((await ticketCall(deps, second!.id, false)).statusCode).toBe(200);
    failing(false);
    expect(watched()).toEqual(["ENG-700"]);
    await applyPass(deps, pass(WEB_ID, WEB_REPO, [vulnerable("CVE-2021-23337"), vulnerable("CVE-2020-8203", "lodash.merge")], { speaksFor: [] }));
    expect(watched()).toEqual(["ENG-700", "ENG-701"]);
  });

  it("made but not started says why when every agent slot is in use", async () => {
    const { deps, saved, labelled } = secured({ running: 2 });
    await applyPass(deps, pass(WEB_ID, WEB_REPO, [vulnerable("CVE-2021-23337")]));
    const body = bodyOf(await ticketCall(deps, findingsIn(saved, WEB_ID)[0]!.id, true));
    expect(body).toMatchObject({ started: false, finding: { ticket: { key: "ENG-700" } } });
    expect(body.notStarted).toContain("Every agent slot is in use (2 of 2)");
    expect(labelled).toEqual([]);
    expect(findingsIn(saved, WEB_ID)[0]!.ticket?.started).toBe(false);
  });

  it("for a leaked credential says where it is and what to do, and nothing of the value", async () => {
    const { deps, saved, linear } = secured();
    await applyPass(deps, pass(WEB_ID, WEB_REPO, [leakedKey()]));
    const [finding] = findingsIn(saved, WEB_ID);
    expect((await ticketCall(deps, finding!.id, false)).statusCode).toBe(200);
    const [ticket] = [...linear.made.values()];
    const all = `${ticket!.title}\n${ticket!.description}`;
    expect(all).not.toContain(SECRET_VALUE);
    expect(all).not.toContain(finding!.anchor);
    expect(all).not.toContain("AKIA");
    expect(ticket!.description).toContain("`config/aws.ts`, line 3");
    expect(ticket!.description).toContain("Rotate this secret");
    // The backlog's rules take a title that names secrets for infrastructure work: this one starts.
    expect(whyNotStart({ title: ticket!.title, description: ticket!.description })).toBeNull();
  });
});

describe("A ticket's text", () => {
  it("is one the backlog's rules let start, with acceptance criteria and within the length of one run", async () => {
    const { deps, saved } = secured();
    await applyPass(deps, pass(WEB_ID, WEB_REPO, Array.from({ length: 9 }, (_, i) => vulnerable(`CVE-2021-${String(30000 + i)}`))));
    const findings = findingsIn(saved, WEB_ID);
    const text = ticketText(findings, { target: workableRepo(WEB_REPO), origin: ORIGIN, byRule: true });
    expect(text.title).toBe("[FE-web] Upgrade lodash to 4.17.21 in package-lock.json (CVE-2021-30000, CVE-2021-30001 and 7 more)");
    expect(text.description).toContain("And 3 more findings of the same change.");
    expect(text.description).toContain("made by the rule in Settings");
    expect(text.description.length).toBeLessThanOrEqual(5_500);
    expect(whyNotStart(text)).toBeNull();
  });
});

describe("A person's word on a finding", () => {
  it("accepts a risk with a reason, for 90 days when no day is named, and it is new again once that passes", async () => {
    const { deps, saved, later } = secured();
    await applyPass(deps, pass(SHOP_ID, SHOP, [vulnerable("CVE-2021-23337")]));
    const [finding] = findingsIn(saved, SHOP_ID);

    const noReason = await stateCall(deps, finding!.id, { state: "accepted" });
    expect(noReason.statusCode).toBe(400);
    const tooLong = await stateCall(deps, finding!.id, { state: "accepted", reason: "Behind the VPN", until: new Date(NOW + 400 * DAY).toISOString().slice(0, 10) });
    expect([tooLong.statusCode, bodyOf(tooLong)]).toEqual([400, { error: "A risk can be accepted for 365 days at most." }]);

    const response = await stateCall(deps, finding!.id, { state: "accepted", reason: "Behind the VPN" });
    expect(response.statusCode).toBe(200);
    const until = new Date(NOW + 90 * DAY).toISOString().slice(0, 10);
    const body = bodyOf(response);
    expect(isFindingDetail(body)).toBe(true);
    expect(body).toMatchObject({ state: "accepted", acceptedUntil: until, decision: { until, reason: "Behind the VPN", by: "octo-cat" } });

    later(91 * DAY);
    expect(stateNow(findingsIn(saved, SHOP_ID)[0]!, deps.now())).toBe("new");
  });

  it("dismisses, takes back, and refuses what the state rules refuse", async () => {
    const { deps, saved } = secured();
    await applyPass(deps, pass(SHOP_ID, SHOP, [vulnerable("CVE-2021-23337")]));
    const [finding] = findingsIn(saved, SHOP_ID);
    const notSetAside = await stateCall(deps, finding!.id, { state: "new" });
    expect([notSetAside.statusCode, bodyOf(notSetAside)]).toEqual([409, { error: SECURITY_SAID.notSetAside }]);
    expect(bodyOf(await stateCall(deps, finding!.id, { state: "dismissed", reason: "Test fixture only" }))).toMatchObject({ state: "dismissed", can: { reopen: true } });
    const twice = await stateCall(deps, finding!.id, { state: "dismissed", reason: "Again" });
    expect([twice.statusCode, bodyOf(twice)]).toEqual([409, { error: SECURITY_SAID.notOpen }]);
    expect(bodyOf(await stateCall(deps, finding!.id, { state: "new" }))).toMatchObject({ state: "new", decision: null });
    const missing = await stateCall(deps, `${SHOP_ID}-${"f".repeat(20)}`, { state: "dismissed", reason: "x" });
    expect([missing.statusCode, bodyOf(missing)]).toEqual([404, { error: SECURITY_SAID.noFinding }]);
  });
});

/** Autopilot's note on a ticket that its run opened a pull request. */
const prNote = (number: number, runId = "0123456789ab") => ({
  id: `note-${number}`,
  body: `**Autopilot** opened a pull request: https://github.com/${WEB_REPO}/pull/${number}\n\nRun ${runId} ended.`,
  createdAt: AT,
});

const scanOf = (change: Partial<KeptScan>): KeptScan => ({
  runId: "feedfacecafe",
  trigger: "pull",
  by: null,
  commit: COMMIT_2,
  startedAt: AT,
  endedAt: AT,
  ok: true,
  detail: null,
  looked: ["dependency"],
  data: null,
  ...change,
});

/** A finding in the web app's repository with a ticket that was sent to Autopilot. */
async function ticketed() {
  const made = secured();
  await applyPass(made.deps, pass(WEB_ID, WEB_REPO, [vulnerable("CVE-2021-23337")]));
  await ticketCall(made.deps, findingsIn(made.saved, WEB_ID)[0]!.id, true);
  const ticketId = findingsIn(made.saved, WEB_ID)[0]!.ticket!.id;
  // Each look at an entry waits a few minutes.
  const tick = async () => {
    made.later(6 * 60_000);
    return await fixLoopStep(made.deps);
  };
  return { ...made, ticketId, tick, finding: () => findingsIn(made.saved, WEB_ID)[0]! };
}

describe("The fix loop", () => {
  it("follows the ticket to its pull request, and only the scan after the merge makes the finding fixed", async () => {
    const { deps, world, saved, ticketId, tick, finding } = await ticketed();
    // No pull request yet.
    expect(await tick()).toBe("");
    expect(finding().state).toBe("ticket");

    world.allNotes[ticketId] = [prNote(12)];
    expect(await tick()).toBe("ENG-700: pull request #12");
    expect(finding()).toMatchObject({ state: "fixing", pull: { number: 12, state: "open", repo: WEB_REPO } });

    world.pulls[12] = { number: 12, url: `https://github.com/${WEB_REPO}/pull/12`, state: "open", endedAt: null, mergedBy: null };
    expect(await tick()).toBe("");
    world.pulls[12] = { ...world.pulls[12]!, state: "merged", endedAt: AT, mergedBy: "octo-cat" };
    expect(await tick()).toBe("ENG-700: pull request #12 merged");
    // Merged is not fixed.
    expect(finding()).toMatchObject({ state: "fixing", pull: { state: "merged" } });

    expect(await tick()).toBe(`scanning ${WEB_REPO} to prove ENG-700`);
    expect(scans.asked).toEqual([{ repo: WEB_REPO, trigger: "pull", by: null }]);

    // The scan reports, and no longer sees it.
    const scanAt = new Date(deps.now()).toISOString();
    await changeRepoSummary(deps, WEB_ID, WEB_REPO, (entry) => ({ ...entry, lastScan: scanOf({ startedAt: scanAt, endedAt: scanAt }) }));
    await applyPass(deps, pass(WEB_ID, WEB_REPO, [], { at: scanAt, commit: COMMIT_2, scan: "feedfacecafe" }));
    expect(finding().state).toBe("fixed");
    await tick();
    expect(readFixLoopDoc(saved.get(FIX_LOOP_KEY)).watching).toEqual([]);
  });

  it("puts a finding back with its ticket when its pull request is closed without being merged", async () => {
    const { world, ticketId, tick, finding } = await ticketed();
    world.allNotes[ticketId] = [prNote(12)];
    await tick();
    world.pulls[12] = { number: 12, url: `https://github.com/${WEB_REPO}/pull/12`, state: "closed", endedAt: AT, mergedBy: null };
    expect(await tick()).toBe("ENG-700: pull request #12 closed");
    expect(finding()).toMatchObject({ state: "ticket", pull: { state: "closed" } });
    expect(finding().history.at(-1)?.text).toBe("Pull request #12 was closed without being merged");
    expect(scans.asked).toEqual([]);

    // A later run opens another, and the finding follows it.
    world.allNotes[ticketId] = [prNote(12), prNote(13, "abcdef012345")];
    expect(await tick()).toBe("ENG-700: pull request #13");
    expect(finding()).toMatchObject({ state: "fixing", pull: { number: 13, state: "open" } });
  });

  it("sends a finding back to its ticket when the scan after the merge still sees it", async () => {
    const { deps, world, ticketId, tick, finding } = await ticketed();
    world.allNotes[ticketId] = [prNote(12)];
    await tick();
    world.pulls[12] = { number: 12, url: `https://github.com/${WEB_REPO}/pull/12`, state: "merged", endedAt: AT, mergedBy: "octo-cat" };
    await tick();
    await tick();
    expect(scans.asked).toHaveLength(1);

    const scanAt = new Date(deps.now()).toISOString();
    await changeRepoSummary(deps, WEB_ID, WEB_REPO, (entry) => ({ ...entry, lastScan: scanOf({ startedAt: scanAt, endedAt: scanAt }) }));
    await applyPass(deps, pass(WEB_ID, WEB_REPO, [vulnerable("CVE-2021-23337")], { at: scanAt, commit: COMMIT_2, scan: "feedfacecafe" }));
    expect(finding().state).toBe("fixing");

    expect(await tick()).toBe("ENG-700: the scan after #12 still sees 1");
    expect(finding()).toMatchObject({ state: "ticket", pull: { number: 12, state: "merged" } });
    expect(finding().history.at(-1)?.text).toBe("The scan of 2222222 after pull request #12 was merged still sees it");
    // Nothing more is asked of it until a run opens another pull request.
    expect(await tick()).toBe("");
    expect(scans.asked).toHaveLength(1);
  });

  it("asks for the next look when the scan after the merge cut the finding's source out of its report", async () => {
    const { deps, world, ticketId, tick, finding } = await ticketed();
    world.allNotes[ticketId] = [prNote(12)];
    await tick();
    world.pulls[12] = { number: 12, url: `https://github.com/${WEB_REPO}/pull/12`, state: "merged", endedAt: AT, mergedBy: "octo-cat" };
    await tick();
    await tick();
    expect(scans.asked).toHaveLength(1);

    // The scan ended well and says it looked for dependencies (another scanner of the kind ended
    // well), but OSV's findings were cut for size: it does not speak for OSV, so nothing is closed.
    const scanAt = new Date(deps.now()).toISOString();
    await changeRepoSummary(deps, WEB_ID, WEB_REPO, (entry) => ({ ...entry, lastScan: scanOf({ startedAt: scanAt, endedAt: scanAt }) }));
    await applyPass(deps, pass(WEB_ID, WEB_REPO, [], { at: scanAt, commit: COMMIT_2, scan: "feedfacecafe", speaksFor: ["gitleaks"] }));
    expect(finding()).toMatchObject({ state: "fixing", pull: { state: "merged" } });

    // The proof is still owed: another scan is asked for.
    expect(await tick()).toBe(`scanning ${WEB_REPO} to prove ENG-700`);
    expect(scans.asked).toHaveLength(2);
  });

  it("waits for a scan that is going, and stops asking for one after a few that did not start", async () => {
    const { deps, saved, world, ticketId, tick } = await ticketed();
    world.allNotes[ticketId] = [prNote(12)];
    await tick();
    world.pulls[12] = { number: 12, url: `https://github.com/${WEB_REPO}/pull/12`, state: "merged", endedAt: AT, mergedBy: null };
    await tick();

    await changeRepoSummary(deps, WEB_ID, WEB_REPO, (entry) => ({ ...entry, going: scanOf({ startedAt: new Date(deps.now()).toISOString(), endedAt: null, ok: null }) }));
    expect(await tick()).toBe("");
    expect(scans.asked).toEqual([]);
    await changeRepoSummary(deps, WEB_ID, WEB_REPO, (entry) => ({ ...entry, going: null }));

    // Every agent slot in use is not a try: a slot frees up.
    scans.answer = { refused: SECURITY_SAID.slotsFull, reason: "slotsFull" };
    for (let i = 0; i < 2; i++) await tick();
    expect(scans.asked).toHaveLength(2);
    expect(readFixLoopDoc(saved.get(FIX_LOOP_KEY)).watching[0]?.tries).toBe(0);
    scans.asked.length = 0;

    scans.answer = { refused: SECURITY_SAID.nothingToScan, reason: "nothingToScan" };
    for (let i = 0; i < 5; i++) await tick();
    expect(scans.asked).toHaveLength(3);
    expect(readFixLoopDoc(saved.get(FIX_LOOP_KEY)).watching[0]?.tries).toBe(3);
  });

  it("lets go of a ticket whose findings a person dismissed", async () => {
    const { deps, saved, tick, finding } = await ticketed();
    await stateCall(deps, finding().id, { state: "dismissed", reason: "Not shipped" });
    await tick();
    expect(readFixLoopDoc(saved.get(FIX_LOOP_KEY)).watching).toEqual([]);
  });

  it("goes on with the next ticket when GitHub fails for one", async () => {
    const { world, ticketId, tick, finding, deps } = await ticketed();
    world.allNotes[ticketId] = [prNote(12)];
    await tick();
    world.pullError = new Error("GitHub answered 502");
    expect(await tick()).toBe("");
    expect(finding().state).toBe("fixing");
    expect(deps.recent.list().map((one) => one.outcome)).toContain("the fix loop could not follow ENG-700: Error: GitHub answered 502");
  });
});

describe("The ticket rule", () => {
  const ruleOn = (saved: Map<string, unknown>, on: boolean) => saved.set(SECURITY_KEYS.settings, { ...defaultSettings(), autoTicket: { on } });
  const packages = (count: number) => Array.from({ length: count }, (_, i) => vulnerable(`CVE-2022-${String(40000 + i)}`, `pkg-${i}`, "2.0.0"));

  it("makes nothing while it is off", async () => {
    const { deps, linear, saved } = secured();
    await applyPass(deps, pass(SHOP_ID, SHOP, packages(2)));
    expect(linear.made.size).toBe(0);
    expect(saved.has(TICKET_RULE_KEY)).toBe(false);
  });

  it("makes a few tickets after a merge, one per fix, and the tick makes the rest; none is started", async () => {
    const { deps, linear, saved, labelled } = secured();
    ruleOn(saved, true);
    // Two of these share a fix: one ticket for both.
    await applyPass(deps, pass(SHOP_ID, SHOP, [...packages(5), vulnerable("CVE-2022-49999", "pkg-0", "2.0.0"), vulnerable("CVE-2023-1", "low-pkg", "1.0.1", 3.1)]));
    expect(linear.made.size).toBe(3);
    expect(readTicketRuleDoc(saved.get(TICKET_RULE_KEY)).waiting).toHaveLength(2);

    // A copy that has not read the team set in Settings yet makes none: they wait for the next tick.
    expect(await fixLoopStep(deps, { teamKnown: false })).toBe("");
    expect(linear.made.size).toBe(3);
    expect(readTicketRuleDoc(saved.get(TICKET_RULE_KEY)).waiting).toHaveLength(2);

    expect(await fixLoopStep(deps)).toBe("the ticket rule saw to 2 waiting");
    expect(linear.made.size).toBe(5);
    expect(readTicketRuleDoc(saved.get(TICKET_RULE_KEY)).waiting).toEqual([]);
    const kept = findingsIn(saved, SHOP_ID);
    expect(kept.filter((finding) => finding.severity === "critical").every((finding) => finding.ticket?.by === null && !finding.ticket.started)).toBe(true);
    expect(kept.find((finding) => finding.severity === "low")?.ticket).toBeNull();
    expect(labelled).toEqual([]);

    // The same look again makes nothing more.
    await applyPass(deps, pass(SHOP_ID, SHOP, packages(5)));
    expect(linear.state.calls).toBe(5);
  });

  it("tries again on the tick when Linear fails, and lets go of what waits once it is turned off", async () => {
    const { deps, linear, saved } = secured();
    ruleOn(saved, true);
    await applyPass(deps, pass(SHOP_ID, SHOP, packages(1)));
    expect(linear.made.size).toBe(1);

    // Linear fails for the next merge's ticket: it waits, and the tick makes it.
    linear.state.fail = "before";
    await applyPass(deps, pass(SHOP_ID, SHOP, packages(2)));
    expect(linear.made.size).toBe(1);
    expect(readTicketRuleDoc(saved.get(TICKET_RULE_KEY)).waiting).toMatchObject([{ tries: 1 }]);
    expect(await fixLoopStep(deps)).toBe("the ticket rule saw to 1 waiting");
    expect(linear.made.size).toBe(2);

    linear.state.fail = "before";
    await applyPass(deps, pass(SHOP_ID, SHOP, packages(3)));
    expect(readTicketRuleDoc(saved.get(TICKET_RULE_KEY)).waiting).toHaveLength(1);
    ruleOn(saved, false);
    expect(await fixLoopStep(deps)).toBe("the ticket rule is off: 1 waiting let go");
    expect(readTicketRuleDoc(saved.get(TICKET_RULE_KEY)).waiting).toEqual([]);
    expect(linear.made.size).toBe(2);
  });
});

it("keeps the summary right as findings get their tickets", async () => {
  const { deps, saved } = secured();
  await applyPass(deps, pass(SHOP_ID, SHOP, [vulnerable("CVE-2021-23337")]));
  await ticketCall(deps, findingsIn(saved, SHOP_ID)[0]!.id, false);
  expect(readSummaryDoc(saved.get(SECURITY_KEYS.summary)).repositories[String(SHOP_ID)]?.counts?.open.critical).toBe(1);
});
