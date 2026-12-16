import { describe, expect, it } from "vitest";
import {
  ALERTS_NOT_ALLOWED,
  ALERTS_NOT_THERE,
  ALERTS_OFF,
  MAX_ALERT_PAGES,
  alertFinding,
  readDependabotAlerts,
} from "../src/github-alerts";
import type { FetchLike } from "../src/http";

/**
 * GitHub's Dependabot alerts, read as findings. Nothing here reaches GitHub: every answer is
 * made up, as GitHub documents its own.
 */

const alert = (number: number, change: Record<string, unknown> = {}) => ({
  number,
  state: "open",
  html_url: `https://github.com/acme/api/security/dependabot/${number}`,
  dependency: { package: { ecosystem: "npm", name: "lodash" }, manifest_path: "package-lock.json", scope: "runtime" },
  security_advisory: {
    ghsa_id: "GHSA-35jh-r3h4-6jhm",
    cve_id: "CVE-2021-23337",
    summary: "Command Injection in lodash",
    description: "lodash versions prior to 4.17.21 are vulnerable to Command Injection via the template function.",
    severity: "high",
    identifiers: [
      { type: "GHSA", value: "GHSA-35jh-r3h4-6jhm" },
      { type: "CVE", value: "CVE-2021-23337" },
    ],
    references: [{ url: "https://nvd.nist.gov/vuln/detail/CVE-2021-23337" }, { url: "javascript:alert(1)" }],
    published_at: "2021-05-06T16:05:51Z",
    updated_at: "2024-03-01T00:00:00Z",
    cvss_severities: { cvss_v3: { vector_string: "CVSS:3.1/AV:N/AC:L/PR:H/UI:N/S:U/C:H/I:H/A:H", score: 7.2 }, cvss_v4: { vector_string: null, score: 0 } },
    cwes: [{ cwe_id: "CWE-94", name: "Code Injection" }],
    epss: [{ percentage: 0.0123, percentile: 0.85 }],
  },
  security_vulnerability: {
    package: { ecosystem: "npm", name: "lodash" },
    severity: "high",
    vulnerable_version_range: "< 4.17.21",
    first_patched_version: { identifier: "4.17.21" },
  },
  ...change,
});

interface Answer {
  status: number;
  body: unknown;
  link?: string;
}

function github(answers: Answer[]) {
  const asked: { url: string; authorization: string }[] = [];
  const fetchImpl: FetchLike = async (url, init) => {
    asked.push({ url, authorization: ((init?.headers ?? {}) as Record<string, string>).authorization ?? "" });
    const answer = answers.shift() ?? { status: 200, body: [] };
    return new Response(typeof answer.body === "string" ? answer.body : JSON.stringify(answer.body), {
      status: answer.status,
      headers: answer.link ? { link: answer.link } : {},
    });
  };
  return { fetchImpl, asked };
}

const read = (fetchImpl: FetchLike) => readDependabotAlerts({ token: "alerts-token", owner: "acme", name: "api", fetchImpl });

describe("GitHub's Dependabot alerts", () => {
  it("are each read as a package's vulnerability, in GitHub's name, with the real ids", async () => {
    const { fetchImpl, asked } = github([{ status: 200, body: [alert(12)] }]);
    const got = await read(fetchImpl);
    expect(got.ok).toBe(true);
    expect(got.note).toBe("");
    expect(asked).toEqual([
      { url: "https://api.github.com/repos/acme/api/dependabot/alerts?state=open&per_page=100", authorization: "Bearer alerts-token" },
    ]);
    const [finding] = got.findings;
    expect(finding).toMatchObject({
      kind: "dependency",
      severity: "high",
      title: "Command Injection in lodash",
      place: { path: "package-lock.json", line: null, commit: null },
      source: { key: "github-alerts", ref: "Alert 12", url: "https://github.com/acme/api/security/dependabot/12" },
    });
    expect(finding!.vulnerability).toMatchObject({
      id: "CVE-2021-23337",
      cve: "CVE-2021-23337",
      aliases: ["GHSA-35jh-r3h4-6jhm"],
      cvss: { score: 7.2, version: "3.1", by: "ghsa" },
      exploited: null,
      epss: { score: 0.0123, percentile: 0.85 },
      package: { ecosystem: "npm", name: "lodash" },
      versions: [],
      fixedIn: "4.17.21",
      cwes: ["CWE-94"],
      references: ["https://nvd.nist.gov/vuln/detail/CVE-2021-23337"],
    });
  });

  it("spells an ecosystem as OSV does, and takes the severity from the score", () => {
    const pip = alertFinding(
      alert(3, {
        dependency: { package: { ecosystem: "pip", name: "Django" }, manifest_path: "requirements.txt" },
        security_advisory: { ...alert(3).security_advisory, severity: "low", cvss_severities: { cvss_v3: { vector_string: "CVSS:3.1/AV:N", score: 9.8 } } },
      }),
    );
    if (typeof pip === "string") throw new Error(pip);
    expect(pip.vulnerability?.package.ecosystem).toBe("PyPI");
    expect(pip.severity).toBe("critical");
    const moderate = alertFinding(alert(4, { security_advisory: { ...alert(4).security_advisory, severity: "moderate", cvss_severities: {} } }));
    if (typeof moderate === "string") throw new Error(moderate);
    expect(moderate.severity).toBe("medium");
  });

  it("reads page after page by GitHub's own links, and goes nowhere else", async () => {
    const next = "https://api.github.com/repositories/1/dependabot/alerts?state=open&per_page=100&after=abc";
    const { fetchImpl, asked } = github([
      { status: 200, body: [alert(1)], link: `<${next}>; rel="next"` },
      { status: 200, body: [alert(2)], link: '<https://evil.test/steal>; rel="next"' },
    ]);
    const got = await read(fetchImpl);
    expect(got.findings.map((one) => one.source.ref)).toEqual(["Alert 1", "Alert 2"]);
    expect(asked.map((one) => one.url)).toEqual([asked[0]!.url, next]);
    expect(got.ok).toBe(true);
  });

  it("is not whole when there are more alerts than are read", async () => {
    const pages = Array.from({ length: MAX_ALERT_PAGES + 1 }, (_, page) => ({
      status: 200,
      body: [alert(page + 1)],
      link: `<https://api.github.com/x?after=${page}>; rel="next"`,
    }));
    const got = await read(github(pages).fetchImpl);
    expect(got.ok).toBe(false);
    expect(got.findings).toHaveLength(MAX_ALERT_PAGES);
    expect(got.note).toMatch(/more than 1000 open alerts/);
  });

  it("is not whole when an alert cannot be read, and keeps the rest", async () => {
    const got = await read(github([{ status: 200, body: [alert(1), { number: 2 }, alert(3, { dependency: { package: { ecosystem: "npm", name: "x" }, manifest_path: "../etc/passwd" } })] }]).fetchImpl);
    expect(got.ok).toBe(false);
    expect(got.findings).toHaveLength(1);
    expect(got.note).toBe("2 of GitHub's open alerts could not be read");
  });

  it("is empty, and says why, when alerts are off or the App may not read them", async () => {
    const off = await read(github([{ status: 403, body: { message: "Dependabot alerts are disabled for this repository." } }]).fetchImpl);
    expect(off).toEqual({ ok: false, note: ALERTS_OFF, findings: [] });
    const refused = await read(github([{ status: 403, body: { message: "Resource not accessible by integration" } }]).fetchImpl);
    expect(refused).toEqual({ ok: false, note: ALERTS_NOT_ALLOWED, findings: [] });
    const gone = await read(github([{ status: 404, body: { message: "Not Found" } }]).fetchImpl);
    expect(gone).toEqual({ ok: false, note: ALERTS_NOT_THERE, findings: [] });
  });

  it("fails as GitHub's when GitHub fails, or answers what is no list", async () => {
    await expect(read(github([{ status: 502, body: "Bad Gateway" }]).fetchImpl)).rejects.toThrow("GitHub answered 502");
    await expect(read(github([{ status: 200, body: "<html>" }]).fetchImpl)).rejects.toThrow("not JSON");
    await expect(read(github([{ status: 200, body: { message: "x" } }]).fetchImpl)).rejects.toThrow("not a list");
  });
});
