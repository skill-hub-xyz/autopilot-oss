import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  SECURITY_LIMITS,
  SECURITY_SAID,
  SEND_SAID,
  isFindingsData,
  isSendFindingsResult,
  signSession,
  tasksIn,
  type SentRepo,
  type SessionClaims,
} from "@autopilot/core";
import {
  OSV,
  SECURITY_KEYS,
  canSend,
  moveByPerson,
  readReportedFinding,
  ticketDone,
  type FindingsDoc,
  type KeptFinding,
  type KeptScan,
  type ReportedFinding,
  type SeenRepository,
} from "@autopilot/core/security";
import type { MergePass } from "@autopilot/core/security/node";
import type { Deps } from "../src/ports";
import { whyNotStart } from "../src/send";
import type { TicketMaker } from "../src/web/ops/port";
import { JOIN_NOT_KEPT, SEND_CHANGED, workableRepo } from "../src/web/security/actions";
import { applyPass, changeFinding, changeRepoSummary } from "../src/web/security/apply";
import { FIX_LOOP_KEY, fixLoopStep, readFixLoopDoc } from "../src/web/security/fix-loop";
import { severalText } from "../src/web/security/ticket-text";
import { NOW, http, httpEvent, securityObjects, securityPortWith, setup, type World } from "./world";

/**
 * Send to Autopilot from Security's list (actions.ts, sendFindings): the findings a person
 * ticked, one ticket for each repository, each sent to Autopilot as the Send sheet sends one.
 * Linear and GitHub are stand-ins; the scan that proves a fix stands in as in security-tickets.
 */
const scans = vi.hoisted(() => ({ asked: [] as string[] }));

vi.mock("../src/web/security/scans", async (original) => ({
  ...(await original<typeof import("../src/web/security/scans")>()),
  launchScan: async (_deps: unknown, ask: { repository: { fullName: string } }) => {
    scans.asked.push(ask.repository.fullName);
    return { started: { runId: "feedfacecafe" } };
  },
}));

beforeEach(() => {
  scans.asked.length = 0;
});

const ORIGIN = "https://autopilot.example.test";
const ADMIN = { id: 4242, login: "octo-cat", name: "Octo Cat", avatarUrl: null };
const WEB_ON: World["web"] = { state: "on", config: { origin: ORIGIN, adminIds: [4242] } };
const RUN_KEY = "k".repeat(40);
const AT = new Date(NOW).toISOString();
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

/** Two repositories Autopilot works on, and one it does not. */
const WEB_ID = 5001;
const WEB_REPO = "acme/site";
const BACK_ID = 5002;
const BACK_REPO = "acme/api";
const SHOP_ID = 4711;
const SHOP = "acme/shop";

const seen = (id: number, fullName: string): SeenRepository => {
  const [owner = "", name = ""] = fullName.split("/");
  return { id, owner, name, fullName, defaultBranch: "main", private: true, archived: false, installationId: 9, language: null, pushedAt: AT };
};

/** Linear's tickets, made once per id. `fail` breaks the next call: before it makes the ticket, or after. */
function fakeLinear() {
  const made = new Map<string, { key: string; url: string; title: string; description: string }>();
  const state = { fail: null as "before" | "after" | null, failFor: null as string | null, calls: 0 };
  let next = 700;
  const maker: TicketMaker = {
    create: async ({ id, title, description }) => {
      state.calls += 1;
      await new Promise((resolve) => setTimeout(resolve, 1));
      // Fails only for a ticket whose title names this, when set.
      const failing = state.fail !== null && (state.failFor === null || title.includes(state.failFor));
      if (failing && state.fail === "before") {
        state.fail = null;
        throw new Error("Linear answered 500");
      }
      let ticket = made.get(id);
      const isNew = ticket === undefined;
      if (!ticket) {
        const key = `ENG-${next++}`;
        ticket = { key, url: `https://linear.app/example/issue/${key}`, title, description };
        made.set(id, ticket);
      }
      if (failing && state.fail === "after") {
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
  made.deps.ui.security = securityPortWith(objects, [seen(WEB_ID, WEB_REPO), seen(BACK_ID, BACK_REPO), seen(SHOP_ID, SHOP)]);
  const linear = fakeLinear();
  const ops = made.deps.ui.ops;
  made.deps.ui.ops = new Proxy(ops, { get: (target, name) => (name === "tickets" ? linear.maker : Reflect.get(target, name)) });
  made.deps.webMemory.callbackBase = "https://abc123.lambda-url.us-east-1.on.aws";
  // The tickets as Linear has them when the Send sheet reads them: open, with no label yet.
  for (let at = 0; at < 6; at++) {
    const key = `ENG-${700 + at}`;
    made.world.others[`linear-${key}`] = { ...made.world.issue!, id: `linear-${key}`, identifier: key, labels: [] };
  }
  made.world.issue = null;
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

/** A vulnerable package. Two CVEs of one package in one file share a fix; two packages do not. */
const vulnerable = (id: string, name = "lodash", fixedIn = "4.17.21", score = 9.8): ReportedFinding =>
  reported({
    kind: "dependency",
    severity: "low",
    title: `A vulnerability in ${name}`,
    detail: `Versions of ${name} before ${fixedIn} are affected.`,
    place: { path: "package-lock.json", line: 812, commit: COMMIT_1, note: `${name} 1.0.0 is locked here.` },
    vulnerability: {
      id,
      aliases: [],
      cvss: [{ score, vector: "CVSS:3.1/AV:N/AC:L/PR:N/UI:N/S:U/C:H/I:H/A:H", version: "3.1", by: "nvd" }],
      exploited: false,
      package: { ecosystem: "npm", name },
      versions: ["1.0.0"],
      fixedIn,
    },
    anchor: "",
    source: { key: OSV, ref: id, url: null },
  });

const pass = (repoId: number, repo: string, findings: ReportedFinding[], change: Partial<MergePass> = {}): MergePass => ({
  repoId,
  repo,
  at: AT,
  commit: COMMIT_1,
  scan: "0123456789ab",
  speaksFor: [OSV],
  findings,
  ...change,
});

const findingsIn = (saved: Map<string, unknown>, repoId: number) => (saved.get(SECURITY_KEYS.findings(repoId)) as FindingsDoc).findings;
const byCve = (saved: Map<string, unknown>, repoId: number, id: string): KeptFinding =>
  findingsIn(saved, repoId).find((finding) => finding.vulnerability?.id === id)!;

const sendCall = (deps: Deps, ids: string[]) => http(asApp("POST", "/api/security/send", JSON.stringify({ ids })), deps);
const ticketCall = (deps: Deps, id: string, start: boolean) =>
  http(asApp("POST", `/api/security/findings/${id}/ticket`, JSON.stringify({ start })), deps);
const sent = async (deps: Deps, ids: string[]): Promise<SentRepo[]> => {
  const response = await sendCall(deps, ids);
  expect(response.statusCode).toBe(200);
  const body = bodyOf(response);
  expect(isSendFindingsResult(body)).toBe(true);
  return body.repos as SentRepo[];
};

/** Four findings in the web app's repository: lodash twice (one fix), next and axios (a fix each). */
const WEB_FINDINGS = () => [
  vulnerable("CVE-2021-23337"),
  vulnerable("CVE-2020-8203"),
  vulnerable("CVE-2025-29927", "next", "14.2.25", 9.1),
  vulnerable("CVE-2023-45857", "axios", "1.6.0", 6.5),
];

describe("Send to Autopilot", () => {
  it("makes one ticket for everything ticked in a repository, the same fixes' other findings with it, and sends it", async () => {
    const { deps, saved, linear, labelled } = secured();
    await applyPass(deps, pass(WEB_ID, WEB_REPO, WEB_FINDINGS()));
    const ticked = [byCve(saved, WEB_ID, "CVE-2021-23337").id, byCve(saved, WEB_ID, "CVE-2025-29927").id];

    const [web, ...rest] = await sent(deps, ticked);
    expect(rest).toEqual([]);
    expect(web).toEqual({
      repo: WEB_REPO,
      outcome: "sent",
      ticket: { key: "ENG-700", url: "https://linear.app/example/issue/ENG-700" },
      findings: 3,
      fellows: 1,
      why: null,
      hasTicket: 0,
      notOpen: 0,
      notFit: 0,
    });
    expect(linear.made.size).toBe(1);
    const [ticket] = [...linear.made.values()];
    expect(ticket!.title).toBe(`[FE-web] Fix 3 security findings in ${WEB_REPO}`);
    expect(ticket!.description).toContain("## Fix 1 of 2: Upgrade lodash to 4.17.21 in package-lock.json (CVE-2020-8203, CVE-2021-23337)");
    expect(ticket!.description).toContain("## Fix 2 of 2: Upgrade next to 14.2.25 in package-lock.json (CVE-2025-29927)");
    expect(labelled).toEqual(["linear-ENG-700"]);

    // Every finding the ticket carries has it, sent; the one not ticked and of another fix does not.
    const kept = findingsIn(saved, WEB_ID);
    const carried = kept.filter((finding) => finding.ticket?.key === "ENG-700");
    expect(carried.map((finding) => finding.vulnerability?.id).sort()).toEqual(["CVE-2020-8203", "CVE-2021-23337", "CVE-2025-29927"]);
    expect(carried.every((finding) => finding.ticket?.started === true && finding.state === "ticket")).toBe(true);
    expect(carried.every((finding) => finding.history.some((event) => event.text === "Ticket ENG-700 sent to Autopilot"))).toBe(true);
    expect(byCve(saved, WEB_ID, "CVE-2023-45857").ticket).toBeNull();
    // The fix loop follows the ticket.
    expect(readFixLoopDoc(saved.get(FIX_LOOP_KEY)).watching).toMatchObject([{ repoId: WEB_ID, key: "ENG-700" }]);
  });

  it("makes a ticket for each repository", async () => {
    const { deps, saved, linear, labelled } = secured();
    await applyPass(deps, pass(WEB_ID, WEB_REPO, WEB_FINDINGS()));
    await applyPass(deps, pass(BACK_ID, BACK_REPO, [vulnerable("CVE-2022-1", "jsonwebtoken", "9.0.0"), vulnerable("CVE-2022-2", "express", "4.19.2")]));
    const ids = [...findingsIn(saved, WEB_ID), ...findingsIn(saved, BACK_ID)].map((finding) => finding.id);

    const repos = await sent(deps, ids);
    expect(repos.map((one) => [one.repo, one.outcome, one.ticket?.key, one.findings, one.fellows])).toEqual([
      [WEB_REPO, "sent", "ENG-700", 4, 0],
      [BACK_REPO, "sent", "ENG-701", 2, 0],
    ]);
    expect(linear.made.size).toBe(2);
    expect([...linear.made.values()].map((one) => one.title)).toEqual([
      `[FE-web] Fix 4 security findings in ${WEB_REPO}`,
      `[BE] Fix 2 security findings in ${BACK_REPO}`,
    ]);
    expect(labelled).toEqual(["linear-ENG-700", "linear-ENG-701"]);
  });

  it("for one fix names the very ticket, with the very text, that the finding's own page makes", async () => {
    const bulk = secured();
    await applyPass(bulk.deps, pass(WEB_ID, WEB_REPO, WEB_FINDINGS()));
    await sent(bulk.deps, [byCve(bulk.saved, WEB_ID, "CVE-2021-23337").id]);

    const page = secured();
    await applyPass(page.deps, pass(WEB_ID, WEB_REPO, WEB_FINDINGS()));
    expect((await ticketCall(page.deps, byCve(page.saved, WEB_ID, "CVE-2021-23337").id, true)).statusCode).toBe(200);

    expect([...bulk.linear.made.entries()]).toEqual([...page.linear.made.entries()]);
    expect([...bulk.linear.made.values()][0]!.title).toBe("[FE-web] Upgrade lodash to 4.17.21 in package-lock.json (CVE-2020-8203, CVE-2021-23337)");
    // And the page, asked after the list, names it as had: nothing is made twice.
    const again = await ticketCall(bulk.deps, byCve(bulk.saved, WEB_ID, "CVE-2020-8203").id, true);
    expect(bodyOf(again)).toEqual({ error: SECURITY_SAID.hasTicket });
    expect(bulk.linear.state.calls).toBe(1);
  });

  it("leaves out and counts a finding that has a ticket or is not open, and makes nothing when nothing is left", async () => {
    const { deps, saved, linear } = secured();
    await applyPass(deps, pass(WEB_ID, WEB_REPO, WEB_FINDINGS()));
    const lodash = byCve(saved, WEB_ID, "CVE-2021-23337");
    const next = byCve(saved, WEB_ID, "CVE-2025-29927");
    const axios = byCve(saved, WEB_ID, "CVE-2023-45857");
    await ticketCall(deps, lodash.id, false);
    await changeFinding(deps, next.id, (kept, now) => moveByPerson(kept, { state: "dismissed", reason: "Not shipped" }, "someone", now));
    expect(linear.state.calls).toBe(1);

    const [only] = await sent(deps, [lodash.id, next.id, `${WEB_ID}-${"f".repeat(20)}`]);
    expect(only).toMatchObject({ repo: WEB_REPO, outcome: "none", ticket: null, findings: 0, hasTicket: 1, notOpen: 2 });
    expect(linear.state.calls).toBe(1);

    const [some] = await sent(deps, [lodash.id, axios.id]);
    expect(some).toMatchObject({ outcome: "sent", ticket: { key: "ENG-701" }, findings: 1, fellows: 0, hasTicket: 1, notOpen: 0 });
  });

  it("gives a ticked finding the ticket already at work on its fix, as its own page would, and counts it as having one", async () => {
    const { deps, saved, linear } = secured();
    await applyPass(deps, pass(WEB_ID, WEB_REPO, [vulnerable("CVE-2021-23337")]));
    await ticketCall(deps, byCve(saved, WEB_ID, "CVE-2021-23337").id, true);
    // A newer CVE of the same package is found after the ticket was made.
    await applyPass(deps, pass(WEB_ID, WEB_REPO, [vulnerable("CVE-2021-23337"), vulnerable("CVE-2020-8203")]));
    const late = byCve(saved, WEB_ID, "CVE-2020-8203");
    expect(late.ticket).toBeNull();

    const [web] = await sent(deps, [late.id]);
    expect(web).toMatchObject({ outcome: "none", ticket: null, hasTicket: 1 });
    expect(byCve(saved, WEB_ID, "CVE-2020-8203").ticket?.key).toBe("ENG-700");
    expect(linear.state.calls).toBe(1);
  });

  it("gives a finding whose ticket is done with it the ticket at work on its fix, its old one to its history", async () => {
    const { deps, saved, linear, later } = secured();
    await applyPass(deps, pass(WEB_ID, WEB_REPO, [vulnerable("CVE-2021-23337")]));
    const first = byCve(saved, WEB_ID, "CVE-2021-23337");
    await ticketCall(deps, first.id, true);
    later(86_400_000);
    // A fellow is found later; then the run merged, and the scan after still saw the first: its ticket is done with it.
    await applyPass(deps, pass(WEB_ID, WEB_REPO, [vulnerable("CVE-2021-23337"), vulnerable("CVE-2020-8203")], { at: new Date(deps.now()).toISOString() }));
    const merged = { repo: WEB_REPO, number: 12, url: `https://github.com/${WEB_REPO}/pull/12`, state: "merged" as const, at: AT };
    await changeFinding(deps, first.id, (finding) => ({ ...finding, state: "ticket", pull: merged }));
    expect(ticketDone(byCve(saved, WEB_ID, "CVE-2021-23337"))).toBe(true);
    // The fellow is ticketed from its own page: a new ticket at work on the fix.
    await ticketCall(deps, byCve(saved, WEB_ID, "CVE-2020-8203").id, true);
    expect(byCve(saved, WEB_ID, "CVE-2020-8203").ticket?.key).toBe("ENG-701");

    const [web] = await sent(deps, [first.id]);
    expect(web).toMatchObject({ outcome: "none", ticket: null, hasTicket: 1 });
    const joined = byCve(saved, WEB_ID, "CVE-2021-23337");
    expect(joined).toMatchObject({ ticket: { key: "ENG-701" }, pull: null });
    expect(joined.history.map((event) => event.text)).toContain("Ticket ENG-700 sent to Autopilot");
    expect(linear.made.size).toBe(2);
  });

  it("starts nothing, and keeps nothing, when a finding it would carry got another ticket while it was made", async () => {
    const { deps, saved, linear, labelled } = secured();
    await applyPass(deps, pass(WEB_ID, WEB_REPO, WEB_FINDINGS()));
    const lodash = byCve(saved, WEB_ID, "CVE-2021-23337");
    const next = byCve(saved, WEB_ID, "CVE-2025-29927");
    // While Linear makes the list's ticket, a person makes one for next on its own page.
    const create = linear.maker.create;
    let meddled = false;
    linear.maker.create = async (input) => {
      if (!meddled) {
        meddled = true;
        expect((await ticketCall(deps, next.id, false)).statusCode).toBe(200);
      }
      return await create(input);
    };

    const [web] = await sent(deps, [lodash.id, next.id]);
    expect(web).toMatchObject({ outcome: "none", ticket: null, findings: 0, hasTicket: 0, notOpen: 0 });
    expect(web!.why).toBe(SEND_CHANGED);
    // The ticket made in Linear is not started, and no finding has it.
    expect(linear.made.size).toBe(2);
    expect(labelled).toEqual([]);
    expect(byCve(saved, WEB_ID, "CVE-2021-23337").ticket).toBeNull();
    expect(byCve(saved, WEB_ID, "CVE-2025-29927").ticket?.key).toBe("ENG-700");
    // Sent again, it carries what can still be sent.
    const [again] = await sent(deps, [lodash.id, next.id]);
    expect(again).toMatchObject({ outcome: "sent", findings: 2, hasTicket: 1 });
  });

  it("joins a ticket at work only while another open finding still holds it, else makes one of its own", async () => {
    const { deps, saved, objects, linear, later } = secured();
    await applyPass(deps, pass(WEB_ID, WEB_REPO, [vulnerable("CVE-2021-23337")]));
    const holder = byCve(saved, WEB_ID, "CVE-2021-23337");
    await ticketCall(deps, holder.id, true);
    later(86_400_000);
    await applyPass(deps, pass(WEB_ID, WEB_REPO, [vulnerable("CVE-2021-23337"), vulnerable("CVE-2020-8203")], { at: new Date(deps.now()).toISOString() }));
    const late = byCve(saved, WEB_ID, "CVE-2020-8203");
    // After the list's first read: the holder is fixed, and the fix loop lets go of its ticket.
    const read = objects.getJsonTagged;
    let reads = 0;
    objects.getJsonTagged = async (key, options) => {
      if (key === SECURITY_KEYS.findings(WEB_ID) && ++reads === 2) {
        await changeFinding(deps, holder.id, (finding) => ({ ...finding, state: "fixed" }));
        saved.set(FIX_LOOP_KEY, { v: 1, watching: [] });
      }
      return await read(key, options);
    };

    const [web] = await sent(deps, [late.id]);
    expect(web).toMatchObject({ outcome: "sent", ticket: { key: "ENG-701" }, findings: 1, hasTicket: 0 });
    expect(byCve(saved, WEB_ID, "CVE-2020-8203").ticket?.key).toBe("ENG-701");
    expect(linear.made.size).toBe(2);
    expect(readFixLoopDoc(saved.get(FIX_LOOP_KEY)).watching).toMatchObject([{ key: "ENG-701" }]);
  });

  it("watches the ticket a finding joins", async () => {
    const { deps, saved } = secured();
    await applyPass(deps, pass(WEB_ID, WEB_REPO, [vulnerable("CVE-2021-23337")]));
    await ticketCall(deps, byCve(saved, WEB_ID, "CVE-2021-23337").id, true);
    await applyPass(deps, pass(WEB_ID, WEB_REPO, [vulnerable("CVE-2021-23337"), vulnerable("CVE-2020-8203")]));
    // Its place on the fix loop's list was lost.
    saved.set(FIX_LOOP_KEY, { v: 1, watching: [] });
    const [web] = await sent(deps, [byCve(saved, WEB_ID, "CVE-2020-8203").id]);
    expect(web).toMatchObject({ outcome: "none", why: null, hasTicket: 1 });
    expect(readFixLoopDoc(saved.get(FIX_LOOP_KEY)).watching).toMatchObject([{ key: "ENG-700" }]);
  });

  it("says to send again, and counts none as having a ticket, when the join could not be kept", async () => {
    const { deps, saved, objects } = secured();
    await applyPass(deps, pass(WEB_ID, WEB_REPO, [vulnerable("CVE-2021-23337")]));
    await ticketCall(deps, byCve(saved, WEB_ID, "CVE-2021-23337").id, true);
    await applyPass(deps, pass(WEB_ID, WEB_REPO, [vulnerable("CVE-2021-23337"), vulnerable("CVE-2020-8203")]));
    const late = byCve(saved, WEB_ID, "CVE-2020-8203");
    const put = objects.putJsonIf;
    objects.putJsonIf = async (key, value, condition) => {
      if (key === SECURITY_KEYS.findings(WEB_ID)) throw new Error("SlowDown");
      return await put(key, value, condition);
    };

    const [web] = await sent(deps, [late.id]);
    expect(web).toMatchObject({ outcome: "none", ticket: null, hasTicket: 0, why: JOIN_NOT_KEPT });
    objects.putJsonIf = put;
    expect(byCve(saved, WEB_ID, "CVE-2020-8203").ticket).toBeNull();
    const [again] = await sent(deps, [late.id]);
    expect(again).toMatchObject({ outcome: "none", why: null, hasTicket: 1 });
  });

  it("goes on with the other repositories when Linear fails for one, and keeps nothing of the one that failed", async () => {
    const { deps, saved, linear } = secured();
    await applyPass(deps, pass(WEB_ID, WEB_REPO, WEB_FINDINGS()));
    await applyPass(deps, pass(BACK_ID, BACK_REPO, [vulnerable("CVE-2022-1", "jsonwebtoken", "9.0.0")]));
    const ids = [...findingsIn(saved, WEB_ID), ...findingsIn(saved, BACK_ID)].map((finding) => finding.id);

    linear.state.fail = "before";
    linear.state.failFor = "site";
    const repos = await sent(deps, ids);
    expect(repos.map((one) => [one.repo, one.outcome, one.ticket?.key ?? null])).toEqual([
      [WEB_REPO, "notMade", null],
      [BACK_REPO, "sent", "ENG-700"],
    ]);
    expect(findingsIn(saved, WEB_ID).every((finding) => finding.ticket === null && finding.state === "new")).toBe(true);
    expect(readFixLoopDoc(saved.get(FIX_LOOP_KEY)).watching.map((one) => one.repoId)).toEqual([BACK_ID]);

    // Sent again: the one that failed is made now, and the other is not made twice.
    const again = await sent(deps, ids);
    expect(again.map((one) => [one.outcome, one.ticket?.key ?? null, one.hasTicket])).toEqual([
      ["sent", "ENG-701", 0],
      ["none", null, 1],
    ]);
    expect(linear.made.size).toBe(2);
  });

  it("asked again after Linear made the ticket but its answer was lost names that ticket, and makes no second", async () => {
    const { deps, saved, linear } = secured();
    await applyPass(deps, pass(WEB_ID, WEB_REPO, WEB_FINDINGS()));
    const ids = findingsIn(saved, WEB_ID).map((finding) => finding.id);
    linear.state.fail = "after";
    expect((await sent(deps, ids)).map((one) => one.outcome)).toEqual(["notMade"]);
    expect(findingsIn(saved, WEB_ID).every((finding) => finding.ticket === null)).toBe(true);
    expect((await sent(deps, ids)).map((one) => [one.outcome, one.ticket?.key])).toEqual([["sent", "ENG-700"]]);
    expect(linear.made.size).toBe(1);
  });

  it("asked twice, or twice at once, makes each ticket once", async () => {
    const { deps, saved, linear } = secured();
    await applyPass(deps, pass(WEB_ID, WEB_REPO, WEB_FINDINGS()));
    const ids = findingsIn(saved, WEB_ID).map((finding) => finding.id);
    const answers = await Promise.all([sendCall(deps, ids), sendCall(deps, ids)]);
    expect(answers.map((answer) => answer.statusCode)).toEqual([200, 200]);
    expect(linear.made.size).toBe(1);
    expect(new Set(findingsIn(saved, WEB_ID).map((finding) => finding.ticket?.key))).toEqual(new Set(["ENG-700"]));

    const [later] = await sent(deps, ids);
    expect(later).toMatchObject({ outcome: "none", ticket: null, hasTicket: 4 });
    expect(linear.made.size).toBe(1);
  });

  it("keeps the ticket when Autopilot does not take it, and says why in the words the finding's page uses", async () => {
    const { deps, saved, labelled } = secured({ running: 2 });
    await applyPass(deps, pass(WEB_ID, WEB_REPO, WEB_FINDINGS()));
    const [web] = await sent(deps, findingsIn(saved, WEB_ID).map((finding) => finding.id));
    expect(web).toMatchObject({ outcome: "notStarted", ticket: { key: "ENG-700" }, findings: 4 });
    expect(web!.why).toBe("Every agent slot is in use (2 of 2). Send it once one is free.");
    expect(labelled).toEqual([]);
    expect(findingsIn(saved, WEB_ID).every((finding) => finding.ticket?.key === "ENG-700" && finding.ticket.started === false)).toBe(true);
  });

  it("sends nothing in a repository Autopilot does not work on, and says so", async () => {
    const { deps, saved, linear } = secured();
    await applyPass(deps, pass(SHOP_ID, SHOP, [vulnerable("CVE-2021-23337")]));
    const [shop] = await sent(deps, findingsIn(saved, SHOP_ID).map((finding) => finding.id));
    expect(shop).toMatchObject({ repo: SHOP, outcome: "none", ticket: null });
    expect(shop!.why).toContain(`Autopilot does not work on ${SHOP}`);
    expect(linear.state.calls).toBe(0);
  });

  it("refuses more findings or repositories than one call may send, and a call that names none", async () => {
    const { deps } = secured();
    const many = Array.from({ length: SECURITY_LIMITS.sendIds + 1 }, (_, at) => `${WEB_ID}-${String(at).padStart(20, "0")}`);
    const tooMany = await sendCall(deps, many);
    expect([tooMany.statusCode, bodyOf(tooMany)]).toEqual([400, { error: SEND_SAID.tooMany }]);
    const repos = Array.from({ length: SECURITY_LIMITS.sendRepos + 1 }, (_, at) => `${9000 + at}-${"a".repeat(20)}`);
    const tooManyRepos = await sendCall(deps, repos);
    expect([tooManyRepos.statusCode, bodyOf(tooManyRepos)]).toEqual([400, { error: SEND_SAID.tooManyRepos }]);
    const none = await sendCall(deps, []);
    expect([none.statusCode, bodyOf(none)]).toEqual([400, { error: SEND_SAID.none }]);
    const missing = await sendCall(deps, [`${WEB_ID}-${"f".repeat(20)}`]);
    expect([missing.statusCode, bodyOf(missing)]).toEqual([404, { error: SECURITY_SAID.noFinding }]);
  });
});

describe("The list, for Send to Autopilot", () => {
  it("marks each finding it may send, with the fix it shares with others", async () => {
    const { deps, saved } = secured();
    await applyPass(deps, pass(WEB_ID, WEB_REPO, WEB_FINDINGS()));
    await applyPass(deps, pass(SHOP_ID, SHOP, [vulnerable("CVE-2021-23337")]));
    await ticketCall(deps, byCve(saved, WEB_ID, "CVE-2025-29927").id, false);

    const response = await http(asApp("GET", "/api/security/findings"), deps);
    const body = bodyOf(response);
    expect(isFindingsData(body)).toBe(true);
    const rows = (body as { findings: { id: string; repo: string; cve: string | null; send?: { fix: string } }[] }).findings;
    const of = (repo: string, cve: string) => rows.find((row) => row.repo === repo && row.cve === cve)!;
    const lodash = [of(WEB_REPO, "CVE-2021-23337"), of(WEB_REPO, "CVE-2020-8203")];
    expect(lodash[0]!.send?.fix).toBeTruthy();
    expect(lodash[1]!.send).toEqual(lodash[0]!.send);
    expect(of(WEB_REPO, "CVE-2023-45857").send?.fix).not.toBe(lodash[0]!.send?.fix);
    // With a ticket at work, or where Autopilot does not work: not sent from the list.
    expect(of(WEB_REPO, "CVE-2025-29927").send).toBeUndefined();
    expect(of(SHOP, "CVE-2021-23337").send).toBeUndefined();
  });
});

/** Autopilot's note on a ticket that its run opened a pull request. */
const prNote = (number: number) => ({
  id: `note-${number}`,
  body: `**Autopilot** opened a pull request: https://github.com/${WEB_REPO}/pull/${number}\n\nRun 0123456789ab ended.`,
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

describe("A ticket for several fixes, through the fix loop", () => {
  /** Three fixes sent in one ticket, its pull request merged, and the scan after it in: `still` are the CVEs it still sees. */
  async function mergedWith(still: ReportedFinding[]) {
    const made = secured();
    const { deps, saved, world } = made;
    await applyPass(deps, pass(WEB_ID, WEB_REPO, WEB_FINDINGS()));
    await sent(deps, findingsIn(saved, WEB_ID).map((finding) => finding.id));
    const ticketId = findingsIn(saved, WEB_ID)[0]!.ticket!.id;
    const tick = async () => {
      made.later(6 * 60_000);
      return await fixLoopStep(deps);
    };
    world.allNotes[ticketId] = [prNote(12)];
    expect(await tick()).toBe("ENG-700: pull request #12");
    expect(findingsIn(saved, WEB_ID).every((finding) => finding.state === "fixing" && finding.pull?.number === 12)).toBe(true);
    world.pulls[12] = { number: 12, url: `https://github.com/${WEB_REPO}/pull/12`, state: "merged", endedAt: AT, mergedBy: "octo-cat" };
    expect(await tick()).toBe("ENG-700: pull request #12 merged");
    expect(await tick()).toBe(`scanning ${WEB_REPO} to prove ENG-700`);
    const scanAt = new Date(deps.now()).toISOString();
    await changeRepoSummary(deps, WEB_ID, WEB_REPO, (entry) => ({ ...entry, lastScan: scanOf({ startedAt: scanAt, endedAt: scanAt }) }));
    await applyPass(deps, pass(WEB_ID, WEB_REPO, still, { at: scanAt, commit: COMMIT_2, scan: "feedfacecafe" }));
    return { ...made, tick };
  }

  it("closes every finding the merged pull request fixed, and lets go of the ticket", async () => {
    const { saved, tick } = await mergedWith([]);
    expect(findingsIn(saved, WEB_ID).map((finding) => finding.state)).toEqual(["fixed", "fixed", "fixed", "fixed"]);
    await tick();
    expect(readFixLoopDoc(saved.get(FIX_LOOP_KEY)).watching).toEqual([]);
  });

  it("sends one the run left unfixed back, with its history, and lets it be sent again in a ticket of its own", async () => {
    const { deps, saved, tick, linear } = await mergedWith([vulnerable("CVE-2023-45857", "axios", "1.6.0", 6.5)]);
    expect(await tick()).toBe("ENG-700: the scan after #12 still sees 1");
    const left = byCve(saved, WEB_ID, "CVE-2023-45857");
    expect(left).toMatchObject({ state: "ticket", ticket: { key: "ENG-700" }, pull: { number: 12, state: "merged" } });
    expect(ticketDone(left)).toBe(true);
    expect(canSend(left, deps.now())).toBe(true);
    expect(findingsIn(saved, WEB_ID).filter((finding) => finding.state === "fixed")).toHaveLength(3);

    // The list offers it again.
    const rows = (bodyOf(await http(asApp("GET", "/api/security/findings"), deps)) as { findings: { id: string; send?: unknown }[] }).findings;
    expect(rows.find((row) => row.id === left.id)?.send).toBeTruthy();

    // Sent again: a new ticket of its own, never the old one named again; the old one stays in its history.
    const [web] = await sent(deps, [left.id]);
    expect(web).toMatchObject({ outcome: "sent", ticket: { key: "ENG-701" }, findings: 1 });
    expect(linear.made.size).toBe(2);
    const now = byCve(saved, WEB_ID, "CVE-2023-45857");
    expect(now).toMatchObject({ state: "ticket", ticket: { key: "ENG-701", started: true }, pull: null });
    const said = now.history.map((event) => event.text);
    expect(said).toContain("Pull request #12 merged");
    expect(said).toContain("The scan of 2222222 after pull request #12 was merged still sees it");
    expect(said.at(-1)).toBe("Ticket ENG-701 sent to Autopilot");
    // The fix loop lets go of the old ticket, and follows the new one.
    await tick();
    expect(readFixLoopDoc(saved.get(FIX_LOOP_KEY)).watching.map((one) => one.key)).toEqual(["ENG-701"]);
  });

  it("lets the finding's own page make it a new ticket and start it, as the list would", async () => {
    const { deps, saved, tick, linear } = await mergedWith([vulnerable("CVE-2023-45857", "axios", "1.6.0", 6.5)]);
    await tick();
    const left = byCve(saved, WEB_ID, "CVE-2023-45857");
    const page = bodyOf(await http(asApp("GET", `/api/security/findings/${left.id}`), deps)) as { can: { ticket: boolean; start: boolean } };
    expect(page.can).toMatchObject({ ticket: true, start: true });

    const response = await ticketCall(deps, left.id, true);
    expect(response.statusCode).toBe(200);
    expect(bodyOf(response)).toMatchObject({ started: true, notStarted: null });
    expect(linear.made.size).toBe(2);
    const now = byCve(saved, WEB_ID, "CVE-2023-45857");
    expect(now).toMatchObject({ state: "ticket", ticket: { key: "ENG-701", started: true }, pull: null });
    expect(now.ticket!.id).not.toBe(left.ticket!.id);
    const said = now.history.map((event) => event.text);
    expect(said.some((text) => text.startsWith("Ticket ENG-700"))).toBe(true);
    expect(said).toContain("Pull request #12 merged");
    expect(said.at(-1)).toBe("Ticket ENG-701 sent to Autopilot");
    // At work now: the page refuses another, and the list offers no tick box.
    expect((await ticketCall(deps, left.id, false)).statusCode).toBe(409);
    await tick();
    expect(readFixLoopDoc(saved.get(FIX_LOOP_KEY)).watching.map((one) => one.key)).toEqual(["ENG-701"]);
  });

  it("names one ticket when the page is pressed twice at once, and the same one the list would name", async () => {
    const { deps, saved, tick, linear } = await mergedWith([vulnerable("CVE-2023-45857", "axios", "1.6.0", 6.5)]);
    await tick();
    const left = byCve(saved, WEB_ID, "CVE-2023-45857");
    const [one, two] = await Promise.all([ticketCall(deps, left.id, false), ticketCall(deps, left.id, false)]);
    expect([one.statusCode, two.statusCode]).toEqual([200, 200]);
    expect(linear.made.size).toBe(2);
    const now = byCve(saved, WEB_ID, "CVE-2023-45857");
    expect(now.ticket).toMatchObject({ key: "ENG-701", started: false });
    expect(now.history.filter((event) => event.text === "Ticket ENG-701 made")).toHaveLength(1);
    // The list, asked after, names it too and makes none.
    const [web] = await sent(deps, [left.id]);
    expect(web).toMatchObject({ outcome: "none", hasTicket: 1 });
    expect(linear.made.size).toBe(2);
  });
});

describe("Forty fixes in one repository", () => {
  const SCORES = [4, 5, 8, 3, 9.5, 6, 7.2];
  async function forty() {
    const made = secured();
    const reports = Array.from({ length: 40 }, (_, at) => vulnerable(`CVE-2024-${String(20000 + at)}`, `library-${String(at).padStart(2, "0")}`, "3.0.0", SCORES[at % SCORES.length]));
    await applyPass(made.deps, pass(WEB_ID, WEB_REPO, reports));
    return { ...made, ids: findingsIn(made.saved, WEB_ID).map((finding) => finding.id) };
  }
  const RANK = { critical: 0, high: 1, medium: 2, low: 3, info: 4 } as const;

  it("make a ticket for the most severe that fit; the rest keep no ticket and go in a ticket of their own next", async () => {
    const { deps, saved, linear, ids } = await forty();
    const [first] = await sent(deps, ids);
    const named = first!.findings;
    expect(named).toBeGreaterThan(5);
    expect(named).toBeLessThan(40);
    expect(first).toMatchObject({ outcome: "sent", ticket: { key: "ENG-700" }, fellows: 0, notFit: 40 - named });
    const ticket = [...linear.made.values()][0]!;
    expect(ticket.title).toBe(`[FE-web] Fix ${named} security findings in ${WEB_REPO}`);
    expect(ticket.description.length).toBeLessThanOrEqual(5_500);
    expect(tasksIn(ticket.description)).toBeLessThanOrEqual(15);
    expect(whyNotStart(ticket)).toBeNull();
    expect(ticket.description).toContain(`## Fix 1 of ${named}: `);
    expect(ticket.description).toContain(`Fix ${named} of ${named}: `);
    expect(ticket.description).not.toContain(`of ${named + 1}`);

    // Only the named fixes' findings have the ticket; none left out is more severe than one in it.
    const kept = findingsIn(saved, WEB_ID);
    const carried = kept.filter((finding) => finding.ticket !== null);
    const rest = kept.filter((finding) => finding.ticket === null);
    expect(carried).toHaveLength(named);
    expect(rest).toHaveLength(40 - named);
    for (const finding of carried) expect(ticket.description).toContain(finding.vulnerability!.id);
    for (const finding of rest) expect(ticket.description).not.toContain(finding.vulnerability!.id);
    const worstLeft = Math.min(...rest.map((finding) => RANK[finding.severity]));
    const leastIn = Math.max(...carried.map((finding) => RANK[finding.severity]));
    expect(worstLeft).toBeGreaterThanOrEqual(leastIn);
    expect(rest.every((finding) => finding.state === "new" && canSend(finding, deps.now()))).toBe(true);

    // The rest go next, straight away, in a ticket with an id of its own.
    const [second] = await sent(deps, rest.map((finding) => finding.id));
    expect(second).toMatchObject({ outcome: "sent", ticket: { key: "ENG-701" }, findings: 40 - named, notFit: 0 });
    expect(linear.made.size).toBe(2);
    expect(new Set([...linear.made.keys()]).size).toBe(2);
  });

  it("sent twice at once still name one ticket", async () => {
    const { deps, linear, ids } = await forty();
    const answers = await Promise.all([sendCall(deps, ids), sendCall(deps, ids)]);
    expect(answers.map((answer) => answer.statusCode)).toEqual([200, 200]);
    expect(linear.made.size).toBe(1);
  });
});

describe("A ticket's text for several fixes", () => {
  async function kept(count: number) {
    const { deps, saved } = secured();
    const reports = Array.from({ length: count }, (_, at) =>
      vulnerable(`CVE-2024-${String(10000 + at)}`, `package-number-${String(at).padStart(2, "0")}`, "2.0.0", [4, 5, 8, 3, 9.5, 6][at % 6]),
    );
    await applyPass(deps, pass(WEB_ID, WEB_REPO, [...reports, vulnerable("CVE-2024-99999", "package-number-00", "2.0.0", 9.9)]));
    const findings = findingsIn(saved, WEB_ID);
    const keys = [...new Set(findings.map((finding) => finding.fixKey))];
    return keys.map((key) => findings.filter((finding) => finding.fixKey === key));
  }

  it("puts the most severe fix first, asks for a commit each, and to carry on past one that cannot be fixed safely", async () => {
    const groups = await kept(3);
    const text = severalText(groups, { target: workableRepo(WEB_REPO), origin: ORIGIN });
    expect(text.title).toBe(`[FE-web] Fix 4 security findings in ${WEB_REPO}`);
    const heads = text.description.split("\n").filter((line) => line.startsWith("## Fix "));
    expect(heads).toEqual([
      "## Fix 1 of 3: Upgrade package-number-00 to 2.0.0 in package-lock.json (CVE-2024-99999, CVE-2024-10000)",
      "## Fix 2 of 3: Upgrade package-number-02 to 2.0.0 in package-lock.json (CVE-2024-10002)",
      "## Fix 3 of 3: Upgrade package-number-01 to 2.0.0 in package-lock.json (CVE-2024-10001)",
    ]);
    expect(text.description).toContain("Make one commit for each fix, and run the repository's tests after each.");
    expect(text.description).toContain("leave it as it is, say in the pull request which one and why, and carry on with the rest.");
    expect(text.description).toContain(`${ORIGIN}/security/findings/`);
    expect(whyNotStart(text)).toBeNull();
  });

  it("names as many fixes as fit, most severe first, numbered out of those, within what the backlog's rules start", async () => {
    const groups = await kept(60);
    const text = severalText(groups, { target: workableRepo(WEB_REPO), origin: ORIGIN });
    const count = text.named.length;
    expect(count).toBeGreaterThan(5);
    expect(count).toBeLessThan(60);
    expect(text.description.length).toBeLessThanOrEqual(5_500);
    expect(tasksIn(text.description)).toBeLessThanOrEqual(15);
    expect(whyNotStart(text)).toBeNull();
    expect(text.description).toContain("## The other fixes, in short");
    // Everything it carries is named, and nothing is counted as left for later.
    expect(text.description).not.toMatch(/And \d+ more/);
    const whole = text.description.split("\n").filter((line) => new RegExp(`^## Fix \\d+ of ${count}: `).test(line)).length;
    const short = text.description.split("\n").filter((line) => new RegExp(`^Fix \\d+ of ${count}: `).test(line)).length;
    expect(whole + short).toBe(count);
    expect(text.title).toBe(`[FE-web] Fix ${text.named.flat().length} security findings in ${WEB_REPO}`);
  });
});
