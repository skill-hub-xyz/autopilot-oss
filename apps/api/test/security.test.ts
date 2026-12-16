import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  SECURITY_SAID,
  signSession,
  signTaskToken,
  verifyRunToken,
  verifyTaskToken,
  type AdvisoriesClaims,
  type FindingStateRequest,
  type ScanClaims,
  type SessionClaims,
  type TaskClaims,
} from "@autopilot/core";
import {
  OSV,
  SECURITY_KEYS,
  emptyRepoSummary,
  isGoing,
  moveByPerson,
  readReportedFinding,
  readSummaryDoc,
  type FindingsDoc,
  type KeptScan,
  type RepoSummary,
  type ReportedFinding,
  type SeenRepository,
  type SummaryDoc,
} from "@autopilot/core/security";
import type { MergePass } from "@autopilot/core/security/node";
import { UpstreamError } from "../src/home";
import { TASK_MINUTES, launchTask } from "../src/launch";
import type { Deps } from "../src/ports";
import { tick } from "../src/tick";
import { WEB_ROUTES } from "../src/web";
import { notBuilt } from "../src/web/route";
import { applyPass, changeFinding, changeFindings, changeRepoSummary, recount } from "../src/web/security/apply";
import { COUNT_MAX_AGE_MS, securityCount } from "../src/web/security/count";
import { runAfterMerge, securityTick, type Merged } from "../src/web/security/hooks";
import { repositoriesSeen, repositoryById, repositoryNamed } from "../src/web/security/registry";
import { SECURITY_ROUTES } from "../src/web/security/routes";
import {
  NoBucket,
  SecurityBusy,
  answering,
  changeDoc,
  findFinding,
  readFindings,
  readManifest,
  readSummary,
  refuse,
  saltFor,
} from "../src/web/security/store";
import { BASE, BRANCH, NOW, RUN_KEY, checkedKey, http, httpEvent, noted, securityObjects, securityPortWith, setup, type World } from "./world";

/**
 * What Security adds to the control function: the calls, the documents
 * and their conditional writes, the merge of a look into the kept findings, the sidebar's
 * count, the list of repositories, the two tasks and the tick's part. What sits behind them
 * has tests of its own.
 *
 * What follows a merge and what runs on the tick have files of their own (ticket-rule.ts,
 * notify.ts, scans.ts, schedule.ts, fix-loop.ts). Here each is a stand-in that says it was
 * called: these tests hold whatever each part does, and they check that the lists
 * in hooks.ts call each one, in order.
 */
const hooked = vi.hoisted(() => ({ called: [] as string[], says: {} as Record<string, string> }));

type MergedLike = { pass: { repo: string }; applied: { fresh: unknown[] } };

vi.mock("../src/web/security/ticket-rule", async (original) => ({
  ...(await original<typeof import("../src/web/security/ticket-rule")>()),
  ticketRule: async (_deps: unknown, merged: MergedLike) => {
    hooked.called.push(`ticket rule: ${merged.applied.fresh.length} new in ${merged.pass.repo}`);
  },
}));
vi.mock("../src/web/security/notify", async (original) => ({
  ...(await original<typeof import("../src/web/security/notify")>()),
  noteMerge: async (_deps: unknown, merged: MergedLike) => {
    hooked.called.push(`alert and trend: ${merged.applied.fresh.length} new in ${merged.pass.repo}`);
  },
}));
vi.mock("../src/web/security/scans", async (original) => ({
  ...(await original<typeof import("../src/web/security/scans")>()),
  settleLostScans: async () => (hooked.called.push("lost scans"), hooked.says["lost scans"] ?? ""),
}));
vi.mock("../src/web/security/schedule", async (original) => ({
  ...(await original<typeof import("../src/web/security/schedule")>()),
  scheduleStep: async () => (hooked.called.push("schedule"), hooked.says.schedule ?? ""),
}));
vi.mock("../src/web/security/fix-loop", async (original) => ({
  ...(await original<typeof import("../src/web/security/fix-loop")>()),
  fixLoopStep: async () => (hooked.called.push("fix loop"), hooked.says["fix loop"] ?? ""),
}));

beforeEach(() => {
  hooked.called.length = 0;
  hooked.says = {};
});

const ORIGIN = "https://autopilot.example.test";
const ADMIN = { id: 4242, login: "octo-cat", name: "Octo Cat", avatarUrl: null };
const WEB_ON: World["web"] = { state: "on", config: { origin: ORIGIN, adminIds: [4242] } };

const sessionFor = (change: Partial<SessionClaims> = {}) =>
  signSession({ v: 1, ...ADMIN, exp: NOW / 1000 + 3600, ...change }, RUN_KEY);

const asApp = (method: string, path: string, body = "", token: string | null = sessionFor()) =>
  httpEvent(method, path, body, {
    origin: ORIGIN,
    ...(token ? { authorization: `Bearer ${token}` } : {}),
    ...(body ? { "content-type": "application/json" } : {}),
  });

const bodyOf = (response: { body: string }) => JSON.parse(response.body) as unknown;

const SHOP_ID = 4711;
const SHOP = "acme/shop";
const COMMIT_1 = "1".repeat(40);
const COMMIT_2 = "2".repeat(40);
const AT = new Date(NOW).toISOString();

const seen = (id: number, fullName: string): SeenRepository => {
  const [owner = "", name = ""] = fullName.split("/");
  return {
    id,
    owner,
    name,
    fullName,
    defaultBranch: "main",
    private: true,
    archived: false,
    installationId: 9,
    language: "TypeScript",
    pushedAt: AT,
  };
};

/** The function with a bucket for Security, and a GitHub App that sees the repositories given. */
function secured(repositories: SeenRepository[] = [seen(SHOP_ID, SHOP)], change: Partial<World> = {}) {
  const made = setup({ web: WEB_ON, ...change });
  const objects = securityObjects();
  made.deps.ui.security = securityPortWith(objects, repositories);
  return { ...made, objects, saved: objects.saved };
}

const reported = (value: Record<string, unknown>): ReportedFinding => {
  const finding = readReportedFinding(value);
  if (typeof finding === "string") throw new Error(finding);
  return finding;
};

/** A vulnerable package, as the matcher reports it. Critical unless the score says otherwise. */
const lodash = (score = 9.8, path = "package-lock.json"): ReportedFinding =>
  reported({
    kind: "dependency",
    severity: "low",
    title: "Prototype pollution in lodash",
    detail: "Versions of lodash before 4.17.21 let an attacker change Object.prototype.",
    place: { path, line: 812, commit: COMMIT_1, note: "lodash 4.17.15 is locked here." },
    vulnerability: {
      id: "GHSA-35JH-R3H4-6JHM",
      aliases: ["CVE-2021-23337"],
      cvss: [{ score, vector: "CVSS:3.1/AV:N/AC:L/PR:N/UI:N/S:U/C:H/I:H/A:H", version: "3.1", by: "nvd" }],
      exploited: false,
      package: { ecosystem: "npm", name: "lodash" },
      versions: ["4.17.15"],
      fixedIn: "4.17.21",
    },
    anchor: "",
    source: { key: OSV, ref: "GHSA-35jh-r3h4-6jhm", url: "https://osv.dev/vulnerability/GHSA-35jh-r3h4-6jhm" },
  });

const sqlInjection = (): ReportedFinding =>
  reported({
    kind: "code",
    severity: "medium",
    title: "SQL built from a request's text",
    detail: "The query is put together from what the caller sent.",
    place: { path: "src/orders.ts", line: 40, commit: COMMIT_1 },
    rule: { id: "javascript.sql-injection", name: "SQL injection" },
    anchor: "h:0f3a",
    source: { key: "opengrep", ref: "javascript.sql-injection" },
  });

const pass = (findings: ReportedFinding[], change: Partial<MergePass> = {}): MergePass => ({
  repoId: SHOP_ID,
  repo: SHOP,
  at: AT,
  commit: COMMIT_1,
  scan: "0123456789ab",
  speaksFor: [OSV, "opengrep"],
  findings,
  ...change,
});

const scanOf = (change: Partial<KeptScan> = {}): KeptScan => ({
  runId: "0123456789ab",
  trigger: "person",
  by: "octo-cat",
  commit: COMMIT_1,
  startedAt: AT,
  endedAt: null,
  ok: null,
  detail: null,
  looked: [],
  data: null,
  ...change,
});

const summaryIn = (saved: Map<string, unknown>): SummaryDoc => readSummaryDoc(saved.get(SECURITY_KEYS.summary));
const findingsIn = (saved: Map<string, unknown>, repoId = SHOP_ID) => saved.get(SECURITY_KEYS.findings(repoId)) as FindingsDoc;

describe("Security's calls", () => {
  // The web app's contract, call for call (packages/core/src/screens/security.ts).
  const CALLS = [
    "GET /api/security/findings",
    "GET /api/security/findings/:id",
    "POST /api/security/findings/:id/ticket",
    "POST /api/security/findings/:id/state",
    "POST /api/security/send",
    "GET /api/security/repositories",
    "POST /api/security/scans",
    "GET /api/security/settings",
    "PUT /api/security/settings",
  ];

  it("are the contract's nine, all in the door's table", () => {
    expect(SECURITY_ROUTES.map((route) => `${route.method} ${route.path}`)).toEqual(CALLS);
    for (const route of SECURITY_ROUTES) expect(WEB_ROUTES).toContain(route);
  });

  it("answer that they are not built yet, to a signed-in person only", async () => {
    const { deps } = secured();
    for (const route of SECURITY_ROUTES.filter((one) => one.handle === notBuilt)) {
      const path = route.path.replace(":id", `${SHOP_ID}-${"a".repeat(20)}`);
      const response = await http(asApp(route.method, path, route.method === "GET" ? "" : "{}"), deps);
      expect(response.statusCode, `${route.method} ${route.path}`).toBe(501);
      expect(bodyOf(response)).toEqual({ error: "not built yet" });
      expect((await http(asApp(route.method, path, "", null), deps)).statusCode).toBe(401);
    }
  });

  it("take a PUT: its body is read, and the browser is told it may send one", async () => {
    const { deps } = secured();
    const preflight = await http(asApp("OPTIONS", "/api/security/settings", "", null), deps);
    expect(preflight.statusCode).toBe(204);
    expect((preflight.headers["access-control-allow-methods"] ?? "").split(", ").sort()).toEqual(["GET", "PUT"]);

    const broken = await http(asApp("PUT", "/api/security/settings", "{when"), deps);
    expect(broken.statusCode).toBe(400);
    expect(bodyOf(broken)).toEqual({ error: "the body is not JSON" });
    // A whole setting, with a schedule for many repositories, is larger than other bodies.
    const large = JSON.stringify({ each: Array.from({ length: 200 }, (_, i) => ({ repo: `acme/service-${i}`, schedule: "day", onPull: true })) });
    expect(large.length).toBeGreaterThan(6_000);
    // Whatever the handler makes of it, the door let it through.
    expect([405, 413]).not.toContain((await http(asApp("PUT", "/api/security/settings", large), deps)).statusCode);
    expect((await http(asApp("PUT", "/api/security/settings", JSON.stringify({ pad: "x".repeat(64_001) })), deps)).statusCode).toBe(413);
    // No other call takes one.
    expect((await http(asApp("PUT", "/api/security/scans", "{}"), deps)).statusCode).toBe(405);
  });

  it("refuse in the contract's words, each with its status", async () => {
    const status = (sentence: string) => refuse(sentence).statusCode;
    expect(status(SECURITY_SAID.noFinding)).toBe(404);
    expect(status(SECURITY_SAID.noRepo)).toBe(404);
    for (const sentence of [
      SECURITY_SAID.scanning,
      SECURITY_SAID.hasTicket,
      SECURITY_SAID.notOpen,
      SECURITY_SAID.notSetAside,
      SECURITY_SAID.noBucket,
      SECURITY_SAID.busy,
    ]) {
      expect(status(sentence), sentence).toBe(409);
    }
    // Every sentence of the contract has a status of its own: none falls through to 400.
    for (const sentence of Object.values(SECURITY_SAID)) {
      expect([404, 409], sentence).toContain(status(sentence));
      expect(bodyOf(refuse(sentence))).toEqual({ error: sentence });
    }
    expect(status("the reason is too long")).toBe(400);
    expect(status("constructor")).toBe(400);

    // What the store throws is answered the same way; anything else is the door's.
    expect(bodyOf(await answering(async () => Promise.reject(new NoBucket())))).toEqual({ error: SECURITY_SAID.noBucket });
    expect(bodyOf(await answering(async () => Promise.reject(new SecurityBusy())))).toEqual({ error: SECURITY_SAID.busy });
    await expect(answering(async () => Promise.reject(new Error("GitHub is down")))).rejects.toThrow("GitHub is down");
  });
});

describe("Security's documents", () => {
  const KEY = "config/security/test.json";
  const read = (value: unknown): { n: number } => (value === null ? { n: 0 } : (value as { n: number }));

  it("are written only on the version that was read", async () => {
    const { deps, saved, objects } = secured();
    expect(await changeDoc(deps, KEY, read, (doc) => ({ n: doc.n + 1 }))).toEqual({ doc: { n: 1 }, changed: true });
    expect(saved.get(KEY)).toEqual({ n: 1 });

    // Somebody else writes between the read and the write, twice: the change is made again on theirs.
    const put = objects.putJsonIf;
    let between = 2;
    objects.putJsonIf = async (key, value, condition) => {
      if (key === KEY && between > 0) {
        between--;
        saved.set(KEY, { n: (saved.get(KEY) as { n: number }).n + 10 });
      }
      return put(key, value, condition);
    };
    let calls = 0;
    const changed = await changeDoc(deps, KEY, read, (doc) => {
      calls++;
      return { n: doc.n + 1 };
    });
    expect(changed).toEqual({ doc: { n: 22 }, changed: true });
    expect(calls).toBe(3);
    expect(saved.get(KEY)).toEqual({ n: 22 });
  });

  it("are left alone when the change says so, and give up when they never stop changing", async () => {
    const { deps, saved, objects } = secured();
    saved.set(KEY, { n: 5 });
    expect(await changeDoc(deps, KEY, read, () => null)).toEqual({ doc: { n: 5 }, changed: false });
    expect(saved.get(KEY)).toEqual({ n: 5 });

    objects.putJsonIf = async (key) => (checkedKey(key), null);
    await expect(changeDoc(deps, KEY, read, (doc) => ({ n: doc.n + 1 }))).rejects.toBeInstanceOf(SecurityBusy);
    expect(saved.get(KEY)).toEqual({ n: 5 });
  });

  it("are nowhere without a bucket, and every read and change says so", async () => {
    const { deps } = setup({ web: WEB_ON });
    await expect(changeDoc(deps, KEY, read, (doc) => doc)).rejects.toBeInstanceOf(NoBucket);
    await expect(readSummary(deps)).rejects.toBeInstanceOf(NoBucket);
    await expect(applyPass(deps, pass([lodash()]))).rejects.toBeInstanceOf(NoBucket);
    await expect(repositoriesSeen(deps)).rejects.toBeInstanceOf(NoBucket);
  });

  it("read as empty when nothing is kept, and the data as not gathered", async () => {
    const { deps } = secured();
    expect((await readSummary(deps)).repositories).toEqual({});
    expect((await readFindings(deps, SHOP_ID, SHOP)).findings).toEqual([]);
    expect(await readManifest(deps)).toBeNull();
    expect(await findFinding(deps, `${SHOP_ID}-${"a".repeat(20)}`)).toBeNull();
    expect(await findFinding(deps, "not-an-id")).toBeNull();
  });

  it("keep one salt for good, and hand each repository its own", async () => {
    const { deps, saved } = secured();
    const first = await saltFor(deps, SHOP_ID);
    expect(first).toMatch(/^[0-9a-f]{64}$/);
    const kept = structuredClone(saved.get(SECURITY_KEYS.salt));
    expect(kept).toMatchObject({ v: 1, salt: "01".repeat(32) });
    // The salt itself is never what a worker is handed.
    expect(first).not.toBe("01".repeat(32));

    expect(await saltFor(deps, SHOP_ID)).toBe(first);
    expect(await saltFor(deps, 4712)).not.toBe(first);
    expect(saved.get(SECURITY_KEYS.salt)).toEqual(kept);
  });
});

describe("a look, merged into what is kept", () => {
  it("keeps the findings under the repository's number, and counts them in the summary", async () => {
    const { deps, saved } = secured();
    const applied = await applyPass(deps, pass([lodash(), sqlInjection()]));
    expect(applied.fresh.map((finding) => finding.title)).toEqual(["Prototype pollution in lodash", "SQL built from a request's text"]);
    expect(applied.counts.open).toEqual({ critical: 1, high: 0, medium: 1, low: 0, info: 0 });

    const doc = findingsIn(saved);
    expect(doc).toMatchObject({ v: 1, repoId: SHOP_ID, repo: SHOP, leftOut: 0 });
    expect(doc.findings.map((finding) => finding.id)).toEqual(applied.fresh.map((finding) => finding.id));
    for (const finding of doc.findings) expect(finding.id).toMatch(new RegExp(`^${SHOP_ID}-[0-9a-f]{20}$`));
    expect(summaryIn(saved).repositories[String(SHOP_ID)]).toMatchObject({
      repo: SHOP,
      counts: { open: { critical: 1, high: 0, medium: 1, low: 0 } },
      lastScan: null,
      going: null,
    });
    // And each is found again by its id alone.
    const found = await findFinding(deps, doc.findings[0]!.id);
    expect(found?.finding.title).toBe("Prototype pollution in lodash");
  });

  it("closes what a source it speaks for no longer reports, and says the scan is over in the same write", async () => {
    const { deps, saved } = secured();
    await changeRepoSummary(deps, SHOP_ID, SHOP, (entry) => ({ ...entry, going: scanOf() }));
    await applyPass(deps, pass([lodash(), sqlInjection()]));

    const ended = scanOf({ runId: "0123456789ac", commit: COMMIT_2, endedAt: AT, ok: true, looked: ["dependency", "code"] });
    const applied = await applyPass(deps, pass([sqlInjection()], { commit: COMMIT_2, scan: ended.runId }), {
      summary: (entry) => ({ ...entry, going: null, lastScan: ended }),
    });
    expect(applied.fixed.map((finding) => finding.title)).toEqual(["Prototype pollution in lodash"]);
    expect(applied.counts.open).toEqual({ critical: 0, high: 0, medium: 1, low: 0, info: 0 });
    expect(summaryIn(saved).repositories[String(SHOP_ID)]).toMatchObject({
      counts: { open: { critical: 0, high: 0, medium: 1, low: 0 }, fixed: 1 },
      going: null,
      lastScan: { runId: "0123456789ac", ok: true },
    });
  });

  it("says when the findings are kept and the summary is not, and a second try puts it right", async () => {
    const { deps, saved, objects } = secured();
    const put = objects.putJsonIf;
    objects.putJsonIf = async (key, value, condition) => (key === SECURITY_KEYS.summary ? null : put(key, value, condition));
    const ended = scanOf({ endedAt: AT, ok: true });
    const over = { summary: (entry: RepoSummary) => ({ ...entry, going: null, lastScan: ended }) };
    const first = await applyPass(deps, pass([lodash()]), over);
    expect(first.summarised).toBe(false);
    expect(findingsIn(saved).findings).toHaveLength(1);
    expect(saved.has(SECURITY_KEYS.summary)).toBe(false);

    objects.putJsonIf = put;
    const again = await applyPass(deps, pass([lodash()]), over);
    expect(again.summarised).toBe(true);
    expect(again.fresh).toEqual([]);
    expect(findingsIn(saved).findings).toHaveLength(1);
    expect(summaryIn(saved).repositories[String(SHOP_ID)]).toMatchObject({ lastScan: { ok: true }, counts: { open: { critical: 1 } } });
  });

  it("never writes over findings it cannot read", async () => {
    const { deps, saved } = secured();
    saved.set(SECURITY_KEYS.findings(SHOP_ID), { v: 2, something: "newer" });
    await expect(applyPass(deps, pass([lodash()]))).rejects.toThrow("cannot be read");
    await expect(readFindings(deps, SHOP_ID)).rejects.toThrow("cannot be read");
    expect(saved.get(SECURITY_KEYS.findings(SHOP_ID))).toEqual({ v: 2, something: "newer" });
    expect(saved.has(SECURITY_KEYS.summary)).toBe(false);
  });

  it("keeps both when two looks end at once", async () => {
    const { deps, saved, objects } = secured();
    const put = objects.putJsonIf;
    let once = true;
    objects.putJsonIf = async (key, value, condition) => {
      if (key === SECURITY_KEYS.findings(SHOP_ID) && once) {
        once = false;
        // Another look lands first: GitHub's alert for the same repository, say.
        objects.putJsonIf = put;
        await applyPass(deps, pass([sqlInjection()], { commit: null, scan: null, speaksFor: [] }));
      }
      return put(key, value, condition);
    };
    await applyPass(deps, pass([lodash()], { speaksFor: [OSV] }));
    expect(findingsIn(saved).findings.map((finding) => finding.kind).sort()).toEqual(["code", "dependency"]);
    expect(summaryIn(saved).repositories[String(SHOP_ID)]?.counts?.open).toEqual({ critical: 1, high: 0, medium: 1, low: 0, info: 0 });
  });

  it("calls the ticket rule, then the alert and trend, after every merge, with what the merge found", async () => {
    const { deps } = secured();
    await applyPass(deps, pass([lodash(), sqlInjection()]));
    expect(hooked.called).toEqual([`ticket rule: 2 new in ${SHOP}`, `alert and trend: 2 new in ${SHOP}`]);
    // The same look again finds nothing new, and they are told so.
    hooked.called.length = 0;
    await applyPass(deps, pass([lodash(), sqlInjection()]));
    expect(hooked.called).toEqual([`ticket rule: 0 new in ${SHOP}`, `alert and trend: 0 new in ${SHOP}`]);
  });

  it("calls what follows a merge, and a part that fails does not undo it", async () => {
    const { deps, saved } = secured();
    const applied = await applyPass(deps, pass([lodash()]));
    const merged: Merged = { pass: pass([lodash()]), applied };
    const called: string[] = [];
    await runAfterMerge(deps, merged, [
      {
        name: "ticket rule",
        run: async () => {
          called.push("ticket rule");
          throw new Error("Linear answered 500");
        },
      },
      {
        name: "alert and trend",
        run: async (_deps, given) => {
          called.push(`alert for ${given.applied.fresh.length} new in ${given.pass.repo}`);
        },
      },
    ]);
    expect(called).toEqual(["ticket rule", `alert for 1 new in ${SHOP}`]);
    expect(noted(deps)).toContain(`security | after the merge for ${SHOP}, the ticket rule failed: Error: Linear answered 500`);
    expect(findingsIn(saved).findings).toHaveLength(1);
  });
});

describe("a finding, changed", () => {
  const dismissed = (reason = "A test fixture, never deployed."): FindingStateRequest => ({ state: "dismissed", reason });

  it("moves by a person's word, and the count follows", async () => {
    const { deps, saved } = secured();
    const applied = await applyPass(deps, pass([lodash(), sqlInjection()]));
    const id = applied.fresh[0]!.id;
    const moved = await changeFinding(deps, id, (finding, now) => moveByPerson(finding, dismissed(), "octo-cat", now));
    expect(moved).toMatchObject({ id, state: "dismissed" });
    expect(findingsIn(saved).findings.find((finding) => finding.id === id)).toMatchObject({ state: "dismissed" });
    expect(summaryIn(saved).repositories[String(SHOP_ID)]?.counts).toMatchObject({
      open: { critical: 0, high: 0, medium: 1, low: 0 },
      dismissed: 1,
    });
  });

  it("answers in the contract's words when it may not, and writes nothing", async () => {
    const { deps, saved } = secured();
    const applied = await applyPass(deps, pass([lodash()]));
    const before = structuredClone(findingsIn(saved));
    const id = applied.fresh[0]!.id;

    expect(await changeFinding(deps, `${SHOP_ID}-${"f".repeat(20)}`, (finding) => finding)).toBe(SECURITY_SAID.noFinding);
    expect(await changeFinding(deps, "no-such-id", (finding) => finding)).toBe(SECURITY_SAID.noFinding);
    // No findings are kept for that repository at all.
    expect(await changeFinding(deps, `99-${"f".repeat(20)}`, (finding) => finding)).toBe(SECURITY_SAID.noFinding);
    expect(await changeFinding(deps, id, () => SECURITY_SAID.notOpen)).toBe(SECURITY_SAID.notOpen);
    expect(findingsIn(saved)).toEqual(before);
    expect(saved.has(SECURITY_KEYS.findings(99))).toBe(false);
  });

  it("changes several of a repository's in one write", async () => {
    const { deps, saved } = secured();
    await applyPass(deps, pass([lodash(), lodash(9.8, "apps/web/package-lock.json"), sqlInjection()]));
    const outcome = await changeFindings(deps, SHOP_ID, (findings, now) =>
      findings.map((finding) => {
        if (finding.kind !== "dependency") return finding;
        const moved = moveByPerson(finding, dismissed(), "octo-cat", now);
        return typeof moved === "string" ? finding : moved;
      }),
    );
    expect(Array.isArray(outcome) && outcome.filter((finding) => finding.state === "dismissed")).toHaveLength(2);
    expect(summaryIn(saved).repositories[String(SHOP_ID)]?.counts).toMatchObject({ dismissed: 2, open: { critical: 0, medium: 1 } });
  });
});

describe("a repository's scan, in the summary", () => {
  it("is claimed by the first of two starts", async () => {
    const { deps, saved } = secured();
    const claim = (runId: string) =>
      changeRepoSummary(deps, SHOP_ID, SHOP, (entry, now) =>
        isGoing(entry.going, now) ? SECURITY_SAID.scanning : { ...entry, going: scanOf({ runId }) },
      );
    expect(await claim("0123456789ab")).toMatchObject({ going: { runId: "0123456789ab" } });
    expect(await claim("0123456789ac")).toBe(SECURITY_SAID.scanning);
    expect(summaryIn(saved).repositories[String(SHOP_ID)]?.going?.runId).toBe("0123456789ab");

    // A scan that never reported counts as lost after a while: the repository can be scanned again.
    deps.now = () => NOW + 46 * 60_000;
    expect(await claim("0123456789ad")).toMatchObject({ going: { runId: "0123456789ad" } });
  });

  it("keeps what the summary says of other repositories", async () => {
    const { deps, saved } = secured();
    await changeRepoSummary(deps, 1, "acme/api", (entry) => ({ ...entry, going: scanOf() }));
    await applyPass(deps, pass([lodash()]));
    expect(Object.keys(summaryIn(saved).repositories).sort()).toEqual(["1", String(SHOP_ID)]);
    expect(summaryIn(saved).repositories["1"]).toEqual({ ...emptyRepoSummary("acme/api"), going: scanOf() });
  });
});

describe("the count beside Security", () => {
  const shell = async (deps: Deps) => bodyOf(await http(asApp("GET", "/api/shell"), deps)) as { counts: Record<string, number> };

  it("is the critical and high findings that wait on a person, in every repository", async () => {
    const { deps } = secured([seen(SHOP_ID, SHOP), seen(4712, "acme/api")]);
    await applyPass(deps, pass([lodash(), sqlInjection()]));
    await applyPass(deps, pass([lodash(7.5), lodash(9.1, "yarn.lock")], { repoId: 4712, repo: "acme/api" }));
    expect(await securityCount(deps)).toBe(3);
    expect((await shell(deps)).counts.security).toBe(3);
  });

  it("is left out when there are none, and without a bucket", async () => {
    const { deps } = secured();
    expect(await securityCount(deps)).toBeNull();
    expect("security" in (await shell(deps)).counts).toBe(false);
    await applyPass(deps, pass([sqlInjection()]));
    expect(await securityCount(deps)).toBeNull();
    expect("security" in (await shell(deps)).counts).toBe(false);

    const bare = setup({ web: WEB_ON });
    expect(await securityCount(bare.deps)).toBeNull();
    expect("security" in (await shell(bare.deps)).counts).toBe(false);
  });

  it("is read once in half a minute, and again after a change", async () => {
    const { deps, objects } = secured();
    await applyPass(deps, pass([lodash()]));
    let reads = 0;
    const get = objects.getJsonTagged;
    objects.getJsonTagged = async (key, options) => {
      if (key === SECURITY_KEYS.summary) reads++;
      return get(key, options);
    };
    expect(await securityCount(deps)).toBe(1);
    expect(await securityCount(deps)).toBe(1);
    expect(reads).toBe(1);
    deps.now = () => NOW + COUNT_MAX_AGE_MS;
    expect(await securityCount(deps)).toBe(1);
    expect(reads).toBe(2);

    // A change is counted at once: a person who dismisses a finding sees the badge follow.
    const id = (await readFindings(deps, SHOP_ID)).findings[0]!.id;
    await changeFinding(deps, id, (finding, now) => moveByPerson(finding, { state: "dismissed", reason: "Not ours." }, "octo-cat", now));
    expect(await securityCount(deps)).toBeNull();
  });

  it("counts a finding again once the risk accepted for it has run out", async () => {
    const { deps, saved } = secured();
    const applied = await applyPass(deps, pass([lodash()]));
    const until = new Date(NOW + 3 * 86_400_000).toISOString().slice(0, 10);
    const accepted = await changeFinding(deps, applied.fresh[0]!.id, (finding, now) =>
      moveByPerson(finding, { state: "accepted", reason: "Behind the VPN until the upgrade.", until }, "octo-cat", now),
    );
    expect(accepted).toMatchObject({ state: "accepted" });
    expect(await securityCount(deps)).toBeNull();
    expect(summaryIn(saved).repositories[String(SHOP_ID)]?.counts?.staleFrom).not.toBeNull();

    // Nobody touches the repository: the day after the acceptance ends, it counts again.
    deps.now = () => NOW + 5 * 86_400_000;
    expect(await securityCount(deps)).toBe(1);
    expect(summaryIn(saved).repositories[String(SHOP_ID)]?.counts?.open.critical).toBe(1);
  });

  it("does not let a summary it cannot count break the frame", async () => {
    const { deps, saved } = secured();
    saved.set(SECURITY_KEYS.summary, {
      v: 1,
      at: AT,
      repositories: { [SHOP_ID]: { repo: SHOP, counts: { open: { critical: "many" }, kinds: {} }, lastScan: null, going: null, inventory: null } },
    });
    expect(await securityCount(deps)).toBeNull();
    const response = await http(asApp("GET", "/api/shell"), deps);
    expect(response.statusCode).toBe(200);
  });

  it("is counted again by hand when asked", async () => {
    const { deps, saved } = secured();
    await applyPass(deps, pass([lodash()]));
    saved.delete(SECURITY_KEYS.summary);
    await recount(deps, SHOP_ID);
    expect(summaryIn(saved).repositories[String(SHOP_ID)]?.counts?.open.critical).toBe(1);
  });
});

describe("the repositories Security covers", () => {
  it("are the ones the GitHub App sees, asked for at most every ten minutes", async () => {
    const { deps, saved } = secured([seen(SHOP_ID, SHOP), seen(1, "Acme/API")]);
    let asked = 0;
    const list = deps.ui.security.repositories;
    deps.ui.security.repositories = async () => {
      asked++;
      return list();
    };
    const first = await repositoriesSeen(deps);
    expect(first.repositories.map((repository) => repository.fullName)).toEqual([SHOP, "Acme/API"]);
    expect(saved.get(SECURITY_KEYS.repositories)).toMatchObject({ v: 1, at: AT, more: false });
    expect(repositoryNamed(first, "acme/api")?.id).toBe(1);
    expect(repositoryById(first, SHOP_ID)?.fullName).toBe(SHOP);
    expect(repositoryNamed(first, "acme/site")).toBeUndefined();

    deps.now = () => NOW + 9 * 60_000;
    await repositoriesSeen(deps);
    expect(asked).toBe(1);
    // Whoever needs the list as it is now says so.
    await repositoriesSeen(deps, { maxAgeMs: 0 });
    expect(asked).toBe(2);
    deps.now = () => NOW + 20 * 60_000;
    await repositoriesSeen(deps);
    expect(asked).toBe(3);
  });

  it("stay as last seen while GitHub cannot be asked, and fail as GitHub's with nothing kept", async () => {
    const { deps } = secured();
    await repositoriesSeen(deps);
    deps.ui.security.repositories = async () => {
      throw new Error("GitHub answered 502");
    };
    deps.now = () => NOW + 60 * 60_000;
    expect((await repositoriesSeen(deps)).repositories.map((repository) => repository.fullName)).toEqual([SHOP]);
    expect(noted(deps)).toContain("security | GitHub could not list the App's repositories: Error: GitHub answered 502");

    const fresh = secured();
    fresh.deps.ui.security.repositories = async () => {
      throw new Error("GitHub answered 502");
    };
    await expect(repositoriesSeen(fresh.deps)).rejects.toBeInstanceOf(UpstreamError);
  });

  it("drop out of the summary when the App no longer sees them, and their findings stay kept", async () => {
    const { deps, saved } = secured([seen(SHOP_ID, SHOP), seen(4712, "acme/api")]);
    await applyPass(deps, pass([lodash()]));
    await applyPass(deps, pass([lodash()], { repoId: 4712, repo: "acme/api" }));
    expect(await securityCount(deps)).toBe(2);

    deps.ui.security.repositories = async () => ({ repositories: [seen(SHOP_ID, SHOP)], more: false });
    await repositoriesSeen(deps, { maxAgeMs: 0 });
    expect(Object.keys(summaryIn(saved).repositories)).toEqual([String(SHOP_ID)]);
    expect(findingsIn(saved, 4712).findings).toHaveLength(1);
    deps.ui.security.memory.count = undefined;
    expect(await securityCount(deps)).toBe(1);

    // A list that is not whole says nothing of what it leaves out.
    deps.ui.security.repositories = async () => ({ repositories: [], more: true });
    await repositoriesSeen(deps, { maxAgeMs: 0 });
    expect(Object.keys(summaryIn(saved).repositories)).toEqual([String(SHOP_ID)]);
  });
});

describe("Security's two tasks", () => {
  const exp = NOW / 1000 + 600;
  const scan: ScanClaims = { v: 1, kind: "scan", runId: "0123456789ab", repo: SHOP, repoId: SHOP_ID, commit: COMMIT_1, exp };
  const advisories: AdvisoriesClaims = { v: 1, kind: "advisories", runId: "0123456789ac", exp };
  const asWorker = (path: string, token: string, body: unknown = {}) =>
    httpEvent("POST", path, JSON.stringify(body), { authorization: `Bearer ${token}` });

  it("start as tasks of their own kind, each with its time", async () => {
    const { deps, launches } = setup();
    expect(TASK_MINUTES.scan).toBe(30);
    expect(TASK_MINUTES.advisories).toBe(60);
    for (const claims of [scan, advisories] as TaskClaims[]) {
      const outcome = await launchTask({ deps, claims, baseUrl: BASE });
      expect(outcome).toMatchObject({ outcome: "started", runId: claims.runId });
      const launch = launches.at(-1)!;
      expect(launch.environment).toMatchObject({
        AUTOPILOT_TASK_KIND: claims.kind,
        AUTOPILOT_DEADLINE_MINUTES: String(TASK_MINUTES[claims.kind]),
      });
      const token = launch.environment.AUTOPILOT_RUN_TOKEN;
      expect(verifyTaskToken(token, RUN_KEY, NOW / 1000)).toMatchObject({ ...claims, exp: NOW / 1000 + (TASK_MINUTES[claims.kind] + 30) * 60 });
      expect(verifyRunToken(token, RUN_KEY, NOW / 1000)).toBeNull();
    }
    expect(launches).toHaveLength(2);
  });

  it("have tokens that name one repository at one commit, or nothing, and say no more", () => {
    const check = (claims: unknown) => verifyTaskToken(signTaskToken(claims as TaskClaims, RUN_KEY), RUN_KEY, NOW / 1000);
    expect(check(scan)).toEqual(scan);
    expect(check(advisories)).toEqual(advisories);
    // Any repository the App sees, not only Autopilot's own three.
    expect(check({ ...scan, repo: "another-org/any.repo" })).not.toBeNull();
    for (const bad of [
      { ...scan, repo: "shop" },
      { ...scan, repoId: 0 },
      { ...scan, repoId: 1.5 },
      { ...scan, repoId: "4711" },
      { ...scan, commit: "main" },
      { ...scan, pull: 7 },
      { ...scan, branch: BRANCH },
      { ...advisories, repo: SHOP },
      { ...advisories, repos: [SHOP] },
    ]) {
      expect(check(bad), JSON.stringify(bad)).toBeNull();
    }
  });
});

describe("Security's part of the tick", () => {
  it("does nothing without a bucket, and leaves the tick's words alone when it has nothing to say", async () => {
    const bare = setup();
    const called: string[] = [];
    const step = { name: "schedule", run: async () => (called.push("schedule"), "started 2 scans") };
    expect(await securityTick(bare.deps, [step])).toBe("");
    expect(called).toEqual([]);

    const { deps } = secured();
    const plain = await tick(bare.deps);
    expect(await tick(deps)).toEqual(plain);
  });

  it("calls the lost scans, the schedule and the fix loop each minute, in that order, and says what they say", async () => {
    const { deps } = secured();
    expect(await securityTick(deps)).toBe("");
    expect(hooked.called).toEqual(["lost scans", "schedule", "fix loop"]);

    hooked.called.length = 0;
    hooked.says = { "lost scans": "1 scan given up", "fix loop": "1 fix proven" };
    const plain = await tick(setup().deps);
    const said = await tick(deps);
    expect(hooked.called).toEqual(["lost scans", "schedule", "fix loop"]);
    expect(said.outcome).toContain("1 scan given up; 1 fix proven");
    expect(said.outcome.startsWith(plain.outcome)).toBe(true);
  });

  it("runs each step, says what they did, and goes on past one that fails", async () => {
    const { deps } = secured();
    const said = await securityTick(deps, [
      { name: "lost scans", run: async () => "" },
      {
        name: "schedule",
        run: async () => {
          throw new Error("ECS answered 500");
        },
      },
      { name: "fix loop", run: async () => "1 fix proven" },
      { name: "more", run: async () => "2 scans started" },
    ]);
    expect(said).toBe("1 fix proven; 2 scans started");
    expect(noted(deps)).toContain("security | the schedule failed on the tick: Error: ECS answered 500");
  });

  it("begins no step once its time is used up", async () => {
    const { deps } = secured();
    let at = NOW;
    deps.now = () => at;
    const called: string[] = [];
    const said = await securityTick(deps, [
      {
        name: "schedule",
        run: async () => {
          called.push("schedule");
          at += 26_000;
          return "started 3 scans";
        },
      },
      { name: "fix loop", run: async () => (called.push("fix loop"), "never") },
    ]);
    expect(said).toBe("started 3 scans");
    expect(called).toEqual(["schedule"]);
    expect(noted(deps)).toContain("security | the tick ran out of time before the fix loop");
  });
});
