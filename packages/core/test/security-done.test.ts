import { describe, expect, it } from "vitest";
import { isFindingDetail, isFindingRow, isFindingsData } from "../src/screens";
import { OSV, readReportedFinding, toDetail, toFindingsData, toRow, withTicket, type KeptFinding, type MayAct } from "../src/security";
import { mergeFindings } from "../src/security/node";

const DAY_1 = "2026-03-02T06:00:00.000Z";
const NOW = Date.parse("2026-03-04T12:00:00.000Z");
const MAY: MayAct = { act: true, start: true, whyNot: null };

function ticketed(): KeptFinding {
  const reported = readReportedFinding({
    kind: "dependency",
    severity: "high",
    title: "Prototype pollution in lodash",
    detail: "",
    place: { path: "package-lock.json", line: 812, commit: "1".repeat(40) },
    vulnerability: {
      id: "GHSA-35JH-R3H4-6JHM",
      aliases: ["CVE-2021-23337"],
      cvss: [],
      exploited: false,
      package: { ecosystem: "npm", name: "lodash" },
      versions: ["4.17.15"],
      fixedIn: "4.17.21",
    },
    anchor: "",
    source: { key: OSV, ref: "GHSA-35jh-r3h4-6jhm" },
  });
  if (typeof reported === "string") throw new Error(reported);
  const [finding] = mergeFindings([], {
    repoId: 4711,
    repo: "acme/shop",
    at: DAY_1,
    commit: "1".repeat(40),
    scan: "0123456789ab",
    speaksFor: [OSV],
    findings: [reported],
  }).findings;
  const ticket = { id: "t1", key: "ENG-1", url: "https://linear.app/acme/issue/ENG-1", at: DAY_1, by: "ada", started: true };
  const withIt = withTicket(finding!, ticket, NOW);
  if (typeof withIt === "string") throw new Error(withIt);
  return withIt;
}

describe("a finding whose ticket is done", () => {
  it("says Done, and the contract reads it", () => {
    const finding = ticketed();
    const row = toRow(finding, NOW, "done");
    expect(row.ticket?.status).toBe("done");
    expect(isFindingRow(row)).toBe(true);
    expect(isFindingDetail(toDetail(finding, NOW, MAY, "done"))).toBe(true);
    const data = toFindingsData([finding], { now: NOW, lastScanAt: null, trend: [], statusOf: () => "done" });
    expect(isFindingsData(data)).toBe(true);
    expect(data.findings[0]?.ticket?.status).toBe("done");
  });

  it("still turns a status the contract does not know into none", () => {
    expect(toRow(ticketed(), NOW, "closed" as never).ticket?.status).toBeNull();
  });
});
