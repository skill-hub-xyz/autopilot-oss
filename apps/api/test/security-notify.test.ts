import { describe, expect, it } from "vitest";
import { needsYouCount, signSession, type HomeScreen, type ShellData, type TrendPoint } from "@autopilot/core";
import { OSV, SECURITY_KEYS, emptyRepoSummary, moveByPerson, readReportedFinding, withTicket, type SummaryDoc } from "@autopilot/core/security";
import type { MergePass } from "@autopilot/core/security/node";
import { applyPass, changeFinding } from "../src/web/security/apply";
import { homeSecurity, trendOf } from "../src/web/security/notify";
import { pushing } from "./push-support";
import { NOW, RUN_KEY, http, httpEvent, noted, securityObjects, securityPortWith, setup, type World } from "./world";

/**
 * The alert for a new critical finding, the day's line of the trend, and Home's Security card
 * (notify.ts). Each merge here is a real one (applyPass), so what follows it runs as it does
 * after a scan.
 */

const ORIGIN = "https://autopilot.example.test";
const OWN = "https://abcdefghijklmnopqrstuvwxyz012345.lambda-url.us-east-1.on.aws";
const WEB_ON: World["web"] = { state: "on", config: { origin: ORIGIN, adminIds: [4242] } };
const SESSION = signSession({ v: 1, id: 4242, login: "octo-cat", name: "Octo Cat", avatarUrl: null, exp: NOW / 1000 + 3600 }, RUN_KEY);
const asApp = (method: string, path: string) => httpEvent(method, path, "", { origin: ORIGIN, authorization: `Bearer ${SESSION}` });

const SHOP_ID = 4711;
const SHOP = "acme/shop";
const COMMIT = "1".repeat(40);
const DAY_MS = 24 * 60 * 60 * 1000;

function secured(change: { contact?: boolean } = {}) {
  const made = setup({ web: WEB_ON });
  const objects = securityObjects();
  made.deps.ui.security = securityPortWith(objects, []);
  if (change.contact !== false) made.deps.webMemory.callbackBase = OWN;
  let now = NOW;
  made.deps.now = () => now;
  return { ...made, objects, saved: objects.saved, later: (ms: number) => (now += ms) };
}

let made = 0;
/** A vulnerable package as OSV reports it, each of its own CVE. */
function vulnerable(severity: string, change: { exploited?: boolean; cve?: string } = {}): Record<string, unknown> {
  made += 1;
  const cve = change.cve ?? `CVE-2024-${String(10_000 + made)}`;
  return {
    kind: "dependency",
    severity,
    title: `A problem in pkg-${made}`,
    detail: "",
    place: { path: "package-lock.json", line: made, commit: COMMIT },
    vulnerability: {
      id: cve,
      aliases: [],
      cvss: [],
      exploited: change.exploited ? { since: "2024-01-02" } : false,
      package: { ecosystem: "npm", name: `pkg-${made}` },
      versions: ["1.0.0"],
      fixedIn: "1.0.1",
    },
    anchor: "",
    source: { key: OSV, ref: cve },
  };
}

function leakedKey(): Record<string, unknown> {
  return {
    kind: "secret",
    severity: "critical",
    title: "AKIA1234 found in config",
    detail: "",
    place: { path: "config/prod.env", line: 3, commit: COMMIT },
    rule: { id: "aws-access-token", name: "AWS access key" },
    anchor: "a".repeat(64),
    source: { key: "gitleaks", ref: "aws-access-token" },
  };
}

function pass(findings: Record<string, unknown>[], scan = "0123456789ab"): MergePass {
  return {
    repoId: SHOP_ID,
    repo: SHOP,
    at: new Date(NOW).toISOString(),
    commit: COMMIT,
    scan,
    speaksFor: [OSV, "gitleaks"],
    findings: findings.map((value) => {
      const finding = readReportedFinding(value);
      if (typeof finding === "string") throw new Error(finding);
      return finding;
    }),
  };
}

const trendIn = (saved: Map<string, unknown>) => (saved.get(SECURITY_KEYS.trend) as { days: TrendPoint[] } | undefined)?.days;

describe("the alert for a new critical finding", () => {
  it("sends none when nothing new is critical", async () => {
    const { deps } = secured();
    const push = pushing(deps);
    await applyPass(deps, pass([vulnerable("high"), vulnerable("medium")]));
    expect(push.sent).toHaveLength(0);
    // The same critical finding seen again is not new: no second alert.
    const log4shell = vulnerable("critical", { cve: "CVE-2021-44228" });
    await applyPass(deps, pass([log4shell], "aaaaaaaaaaaa"));
    expect(push.sent).toHaveLength(1);
    await applyPass(deps, pass([log4shell], "bbbbbbbbbbbb"));
    expect(push.sent).toHaveLength(1);
  });

  it("sends one alert for several, and counts a known-exploited high one as critical", async () => {
    const { deps } = secured();
    const push = pushing(deps);
    await applyPass(deps, pass([vulnerable("critical"), vulnerable("critical"), vulnerable("high", { exploited: true }), vulnerable("high")]));
    expect(push.sent).toHaveLength(1);
    const alert = push.read(0);
    expect(alert.title).toBe("3 new critical findings in acme/shop");
    expect(alert.body).toMatch(/^CVE-2024-\d+, CVE-2024-\d+, CVE-2024-\d+\. 1 known to be exploited\.$/);
    expect(alert.path).toBe("/security?repo=acme%2Fshop");
    expect(alert.id).toBe(`security:${SHOP_ID}:0123456789ab`);
  });

  it("opens the finding's own page when it is one", async () => {
    const { deps, saved } = secured();
    const push = pushing(deps);
    await applyPass(deps, pass([vulnerable("critical", { cve: "CVE-2021-44228", exploited: true }), vulnerable("low")]));
    const alert = push.read(0);
    const kept = (saved.get(SECURITY_KEYS.findings(SHOP_ID)) as { findings: { id: string; severity: string }[] }).findings;
    const id = kept.find((finding) => finding.severity === "critical")!.id;
    expect(alert).toMatchObject({ title: "New critical finding in acme/shop", path: `/security/findings/${id}` });
    expect(alert.body).toMatch(/^CVE-2021-44228: A problem in pkg-\d+\. Known to be exploited\.$/);
  });

  it("says nothing of a secret but that there is one", async () => {
    const { deps } = secured();
    const push = pushing(deps);
    await applyPass(deps, pass([leakedKey()]));
    const alert = push.read(0);
    expect(alert.body).toBe("A leaked secret.");
    expect(JSON.stringify(alert)).not.toMatch(/AKIA|config|aws|prod\.env/i);
  });

  it("leaves the merge standing, and the trend written, when the alert cannot go out", async () => {
    const { deps, saved } = secured();
    // The push service cannot be reached.
    const push = pushing(deps, () => {
      throw new Error("push service down");
    });
    const applied = await applyPass(deps, pass([vulnerable("critical")], "aaaaaaaaaaaa"));
    expect(applied.fresh).toHaveLength(1);
    expect(push.sent).toHaveLength(1);
    expect(noted(deps).join("\n")).toMatch(/security:4711:aaaaaaaaaaaa: 0 sent, 1 failed \(0\)/);
    // The list of browsers cannot be read.
    push.objects.getJsonTagged = async () => {
      throw new Error("bucket down");
    };
    const again = await applyPass(deps, pass([vulnerable("critical")], "bbbbbbbbbbbb"));
    expect(again.fresh).toHaveLength(1);
    expect((saved.get(SECURITY_KEYS.findings(SHOP_ID)) as { findings: unknown[] }).findings).toHaveLength(2);
    expect(trendIn(saved)?.[0]).toMatchObject({ open: { critical: 1 }, found: 2, fixed: 1 });
    expect(noted(deps).join("\n")).toMatch(/security:4711:bbbbbbbbbbbb not sent: .*bucket down/);
  });

  it("sends none, and says why, while Autopilot's own address is not known", async () => {
    const { deps } = secured({ contact: false });
    const push = pushing(deps);
    await applyPass(deps, pass([vulnerable("critical")]));
    expect(push.sent).toHaveLength(0);
    expect(noted(deps).join("\n")).toMatch(/own address is not known yet/);
  });
});

describe("the trend", () => {
  it("keeps one line a day: the last merge's open findings, and the day's found and fixed added up", async () => {
    const { deps, saved, later } = secured();
    const a = vulnerable("critical");
    const b = vulnerable("high");
    const c = vulnerable("medium");
    await applyPass(deps, pass([a, b, c], "aaaaaaaaaaaa"));
    later(60 * 60 * 1000);
    // The second scan that day no longer sees the medium one.
    await applyPass(deps, pass([a, b], "bbbbbbbbbbbb"));
    const day = new Date(NOW).toISOString().slice(0, 10);
    expect(trendIn(saved)).toEqual([{ day, open: { critical: 1, high: 1, medium: 0, low: 0, info: 0 }, found: 3, fixed: 1 }]);
    expect(await trendOf(deps)).toEqual(trendIn(saved));

    later(DAY_MS);
    await applyPass(deps, pass([a], "cccccccccccc"));
    const next = new Date(NOW + DAY_MS + 60 * 60 * 1000).toISOString().slice(0, 10);
    expect(trendIn(saved)?.map((point) => point.day)).toEqual([day, next]);
    expect(trendIn(saved)?.[1]).toEqual({ day: next, open: { critical: 1, high: 0, medium: 0, low: 0, info: 0 }, found: 0, fixed: 1 });
  });

  it("counts every repository's open findings, from the summary", async () => {
    const { deps, saved } = secured();
    const other = emptyRepoSummary("acme/web");
    const summary: SummaryDoc = {
      v: 1,
      at: new Date(NOW).toISOString(),
      repositories: {
        "99": {
          ...other,
          counts: {
            open: { critical: 2, high: 3, medium: 0, low: 1, info: 0 },
            exploited: 1,
            kinds: { dependency: 6, code: 0, secret: 0, image: 0, workflow: 0 },
            accepted: 0,
            dismissed: 0,
            fixed: 0,
            staleFrom: null,
          },
        },
      },
    };
    saved.set(SECURITY_KEYS.summary, summary);
    await applyPass(deps, pass([vulnerable("critical")]));
    expect(trendIn(saved)?.[0]?.open).toEqual({ critical: 3, high: 3, medium: 0, low: 1, info: 0 });
  });

  it("is empty without a bucket, and when what is kept cannot be read", async () => {
    expect(await trendOf(setup().deps)).toEqual([]);
    const { deps, saved } = secured();
    saved.set(SECURITY_KEYS.trend, { v: 1, days: [{ day: "nonsense" }, { day: "2026-01-02", open: {}, found: 1, fixed: 0 }] });
    expect(await trendOf(deps)).toEqual([]);
    deps.ui.security.objects!.getJsonTagged = async () => {
      throw new Error("bucket down");
    };
    expect(await trendOf(deps)).toEqual([]);
  });
});

describe("Home's Security card", () => {
  const card = async (deps: Parameters<typeof homeSecurity>[0]) => homeSecurity(deps);
  const keptIds = (saved: Map<string, unknown>) =>
    (saved.get(SECURITY_KEYS.findings(SHOP_ID)) as { findings: { id: string; severity: string }[] }).findings;

  it("counts each finding that waits on a decision once, with the exploited part of it, and is not there with none", async () => {
    const { deps } = secured();
    expect(await card(deps)).toBeUndefined();
    await applyPass(deps, pass([vulnerable("high")]));
    expect(await card(deps)).toBeUndefined();
    await applyPass(
      deps,
      pass([vulnerable("critical", { exploited: true }), vulnerable("critical"), vulnerable("high", { exploited: true }), vulnerable("high")], "dddddddddddd"),
    );
    expect(await card(deps)).toEqual({ count: 3, exploited: 2, repos: 1 });
    const home = JSON.parse((await http(asApp("GET", "/api/home"), deps)).body) as HomeScreen;
    expect(home.security).toEqual({ count: 3, exploited: 2, repos: 1 });
    // The top bar counts the card as one thing that needs you, as Home does.
    const shell = JSON.parse((await http(asApp("GET", "/api/shell"), deps)).body) as ShellData;
    expect(shell.needsYou).toBe(needsYouCount(home));
    expect(shell.needsYou).toBe(home.gates.length + 1);
  });

  it("stops counting a finding the moment it has a ticket, is accepted or is not a problem, and counts it again when reopened", async () => {
    const { deps, saved } = secured();
    await applyPass(deps, pass([vulnerable("critical"), vulnerable("critical"), vulnerable("critical")]));
    expect(await card(deps)).toEqual({ count: 3, exploited: 0, repos: 1 });
    const [one, two, three] = keptIds(saved).map((finding) => finding.id);
    const ticket = { id: "t1", key: "ENG-1", url: "https://linear.app/acme/issue/ENG-1", at: new Date(NOW).toISOString(), by: "ada", started: false };
    await changeFinding(deps, one!, (finding, now) => withTicket(finding, ticket, now));
    expect(await card(deps)).toEqual({ count: 2, exploited: 0, repos: 1 });
    await changeFinding(deps, two!, (finding, now) => moveByPerson(finding, { state: "accepted", until: "2027-03-01", reason: "behind a VPN" }, "ada", now));
    await changeFinding(deps, three!, (finding, now) => moveByPerson(finding, { state: "dismissed", reason: "test fixture" }, "ada", now));
    expect(await card(deps)).toBeUndefined();
    await changeFinding(deps, three!, (finding, now) => moveByPerson(finding, { state: "new" }, "ada", now));
    expect(await card(deps)).toEqual({ count: 1, exploited: 0, repos: 1 });
  });

  it("shows no card for a summary written before it was counted", async () => {
    const { deps, saved } = secured();
    await applyPass(deps, pass([vulnerable("critical")]));
    const summary = structuredClone(saved.get(SECURITY_KEYS.summary)) as SummaryDoc;
    delete summary.repositories[String(SHOP_ID)]!.counts!.undecided;
    saved.set(SECURITY_KEYS.summary, summary);
    expect(await card(deps)).toBeUndefined();
    // Nor for one that is not as the engine writes it.
    (summary.repositories[String(SHOP_ID)]!.counts as unknown as Record<string, unknown>).undecided = { count: 1, exploited: 2 };
    saved.set(SECURITY_KEYS.summary, summary);
    expect(await card(deps)).toBeUndefined();
  });

  it("leaves Home whole when Security's summary cannot be read", async () => {
    const { deps } = secured();
    await applyPass(deps, pass([vulnerable("critical")]));
    deps.ui.security.objects!.getJsonTagged = async () => {
      throw new Error("bucket down");
    };
    expect(await card(deps)).toBeUndefined();
    const response = await http(asApp("GET", "/api/home"), deps);
    expect(response.statusCode).toBe(200);
    const home = JSON.parse(response.body) as HomeScreen;
    expect(home.security).toBeUndefined();
    expect(home.gates).toEqual([]);
  });

  it("is not there without a bucket", async () => {
    const { deps } = setup({ web: WEB_ON });
    const home = JSON.parse((await http(asApp("GET", "/api/home"), deps)).body) as HomeScreen;
    expect(home.security).toBeUndefined();
  });
});
