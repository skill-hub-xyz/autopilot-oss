import { describe, expect, it } from "vitest";
import type { CodeClaims, PullExplanation } from "@autopilot/core";
import { isPullSecurityCheck } from "@autopilot/core/screens";
import { OSV, SECURITY_KEYS, pullCheckBranchKey, type SeenRepository } from "@autopilot/core/security";
import type { Deps } from "../src/ports";
import type { FeaturePullRead } from "../src/web/development/features";
import { addSecurityChecks } from "../src/web/security/pull-card";
import { handlePullCheck } from "../src/web/security/pull-check";
import { NOW, securityObjects, securityPortWith, setup } from "./world";

/**
 * The ticket page's Security check card, on the control function's side: from a pull request to
 * the newest check of its branch, made into what the card shows, and never in the page's way.
 */

const SHOP_ID = 4711;
const SHOP = "acme/shop";
const BRANCH = "autopilot/eng-9";
const HEAD = "d".repeat(40);
const OLDER = "e".repeat(40);
const SECRET = "ghp_NeverKeptNeverSentNeverShown0123456789";
const AT = new Date(NOW).toISOString();
const ON = { v: 1, when: { schedule: { every: "day", hour: 6, weekday: 1 }, onPull: true } };
const OFF = { v: 1, when: { schedule: { every: "day", hour: 6, weekday: 1 }, onPull: false } };

const seen = (id: number, fullName: string): SeenRepository => {
  const [owner = "", name = ""] = fullName.split("/");
  return { id, owner, name, fullName, defaultBranch: "main", private: true, archived: false, installationId: 9, language: "Go", pushedAt: AT };
};

const claims = (runId = "0123456789ab"): CodeClaims => ({ v: 1, runId, issueId: "issue-1", issueKey: "ENG-9", repo: SHOP, branch: BRANCH, exp: NOW / 1000 + 3600 });

function world(settings: unknown = ON) {
  const made = setup();
  const objects = securityObjects();
  objects.saved.set(SECURITY_KEYS.settings, settings);
  const reads: string[] = [];
  const getJsonTagged = objects.getJsonTagged;
  objects.getJsonTagged = async (key, options) => {
    reads.push(key);
    return await getJsonTagged(key, options);
  };
  made.deps.ui.security = securityPortWith(objects, [seen(SHOP_ID, SHOP)]);
  return { deps: made.deps, saved: objects.saved, objects, reads };
}

const lodash = {
  kind: "dependency",
  severity: "low",
  title: "Prototype pollution in lodash",
  place: { path: "package-lock.json", line: 812, commit: null },
  vulnerability: {
    id: "GHSA-35JH-R3H4-6JHM",
    aliases: ["CVE-2021-23337"],
    cvss: [{ score: 9.8, vector: "CVSS:3.1/AV:N/AC:L/PR:N/UI:N/S:U/C:H/I:H/A:H", version: "3.1", by: "nvd" }],
    exploited: false,
    package: { ecosystem: "npm", name: "lodash" },
    versions: ["4.17.15"],
    fixedIn: "4.17.21",
  },
  anchor: "",
  source: { key: OSV, ref: "GHSA-35jh-r3h4-6jhm" },
};

const secret = {
  kind: "secret",
  severity: "high",
  title: `GITHUB_TOKEN = "${SECRET}"`,
  place: { path: "config/settings.py", line: 2, commit: null },
  rule: { id: "github-pat", name: "GitHub Personal Access Token" },
  anchor: "0123456789abcdef0123456789abcdef",
  source: { key: "gitleaks", ref: "github-pat" },
};

const code = (n: number) => ({
  kind: "code",
  severity: "medium",
  title: `SQL built from a request's text ${n}`,
  place: { path: `src/orders-${n}.ts`, line: 40, commit: null },
  rule: { id: "javascript.sql-injection", name: "SQL injection" },
  anchor: `h:${n}`,
  source: { key: "opengrep", ref: "javascript.sql-injection" },
});

const scanners = ["gitleaks", "opengrep", OSV].map((key) => ({ key, version: "1", ok: true, note: "", seconds: 1 }));

/** A run's check, handed in as the run does. */
async function checked(deps: Deps, commit: string, findings: unknown[], runId?: string) {
  const response = await handlePullCheck({ claims: claims(runId), body: { what: "found", commit, data: null, scanners, findings, more: 0 }, deps });
  expect(response.statusCode).toBe(200);
}

const found = (repo = SHOP, branch = BRANCH, headSha = HEAD): FeaturePullRead =>
  ({ repo: "web", pull: { repo, number: 7, url: `https://github.com/${repo}/pull/7`, state: "open" }, detail: { number: 7, branch, headSha } }) as unknown as FeaturePullRead;

const shown = (): PullExplanation => ({
  repo: "web",
  pull: { repo: SHOP, number: 7, url: `https://github.com/${SHOP}/pull/7`, state: "open" },
  headSha: HEAD,
  state: "none",
  explanation: null,
  error: null,
  startedAt: null,
});

async function card(deps: Deps, pulls = [found()]) {
  const entries = pulls.map(shown);
  await addSecurityChecks(deps, pulls, entries);
  return entries.map((entry) => entry.security);
}

describe("the ticket page's Security check", () => {
  it("finds a pull request's check from its branch in one read, made at its head commit", async () => {
    const { deps, reads } = world();
    await checked(deps, HEAD, [lodash, secret]);
    reads.length = 0;
    const [security] = await card(deps);
    expect(isPullSecurityCheck(security)).toBe(true);
    expect(security).toEqual({
      ran: true,
      commit: HEAD,
      atHead: true,
      at: AT,
      count: 2,
      findings: [
        { severity: "critical", title: "Prototype pollution in lodash", place: "package-lock.json:812" },
        { severity: "high", title: "A leaked secret", place: "config/settings.py" },
      ],
      more: false,
      note: null,
    });
    // The settings once for the page, then the one check.
    expect(reads).toEqual([SECURITY_KEYS.settings, pullCheckBranchKey(SHOP, BRANCH)]);
  });

  it("a leaked secret is only that, with its file: no value, no rule, no match", async () => {
    const { deps } = world();
    await checked(deps, HEAD, [secret]);
    const text = JSON.stringify(await card(deps));
    expect(text).not.toContain(SECRET);
    expect(text).not.toContain("GitHub Personal Access Token");
    expect(text).not.toContain("config/settings.py:2");
  });

  it("the newest check is shown; one of an older commit than the head says so", async () => {
    const { deps } = world();
    await checked(deps, OLDER, [lodash], "aaaaaaaaaaaa");
    expect((await card(deps))[0]).toMatchObject({ commit: OLDER, atHead: false, count: 1 });
    await checked(deps, HEAD, [], "bbbbbbbbbbbb");
    expect((await card(deps))[0]).toMatchObject({ commit: HEAD, atHead: true, count: 0, findings: [], more: false });
  });

  it("lists five at most, and says there are more", async () => {
    const { deps } = world();
    await checked(deps, HEAD, Array.from({ length: 8 }, (_, n) => code(n)));
    const [security] = await card(deps);
    expect(security?.findings).toHaveLength(5);
    expect(security).toMatchObject({ count: 8, more: true });
  });

  it("a check that could not run says why", async () => {
    const { deps } = world();
    await handlePullCheck({ claims: claims(), body: { what: "failed", commit: HEAD, note: "There was no time left in the run to check it." }, deps });
    expect((await card(deps))[0]).toMatchObject({ ran: false, count: 0, findings: [], note: "There was no time left in the run to check it." });
  });

  it("reads nothing for a repository whose setting is off, nor without a bucket, nor for a branch never checked", async () => {
    const off = world(OFF);
    await checked(off.deps, HEAD, [lodash]);
    off.reads.length = 0;
    expect(await card(off.deps)).toEqual([undefined]);
    expect(off.reads).toEqual([SECURITY_KEYS.settings]);

    const on = world();
    expect(await card(on.deps, [found(SHOP, "another-branch")])).toEqual([undefined]);

    const bare = setup();
    bare.deps.ui.security = securityPortWith(null, []);
    expect(await card(bare.deps)).toEqual([undefined]);
  });

  it("whatever cannot be read leaves the field out, and never fails the page", async () => {
    const { deps, saved, objects } = world();
    saved.set(pullCheckBranchKey(SHOP, BRANCH), { v: 1, checked: true, commit: HEAD, at: AT, fresh: [{ id: "not a row" }], notes: [] });
    expect(await card(deps)).toEqual([undefined]);
    objects.getJsonTagged = async () => {
      throw new Error("S3 is down");
    };
    expect(await card(deps)).toEqual([undefined]);
  });
});
