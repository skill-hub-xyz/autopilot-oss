import { describe, expect, it } from "vitest";
import { SECURITY_SAID } from "../src/screens/security";
import { SECURITY_KEYS, readSourceNotes, readSummaryDoc } from "../src/security";

/** What the control function's side of Security added to the seams: three refusals, and a repository's notes by source. */

describe("the refusals of a scan that cannot start", () => {
  it("are sentences of their own, none another's", () => {
    const added = [SECURITY_SAID.slotsFull, SECURITY_SAID.nothingToScan, SECURITY_SAID.noAddress];
    expect(added).toEqual([
      "every agent slot is in use: try again when a run ends",
      "the repository's branch has no commit to scan",
      "Autopilot does not know its own address yet, so a scan could not report back: try again in a few minutes",
    ]);
    expect(new Set(Object.values(SECURITY_SAID)).size).toBe(Object.values(SECURITY_SAID).length);
  });
});

describe("a repository's notes by source", () => {
  it("are kept on its summary when there is something to say, and left out otherwise", () => {
    const entry = { repo: "acme/shop", counts: null, lastScan: null, going: null, inventory: null };
    const read = readSummaryDoc({
      v: 1,
      at: "2027-01-01T00:00:00Z",
      repositories: { "1": { ...entry, sourceNotes: { "github-alerts": "Dependabot alerts are off in this repository" } }, "2": entry },
    });
    expect(read.repositories["1"]!.sourceNotes).toEqual({ "github-alerts": "Dependabot alerts are off in this repository" });
    expect("sourceNotes" in read.repositories["2"]!).toBe(false);
    expect(SECURITY_KEYS.summary).toBe("config/security/summary.json");
  });

  it("keep only a source's key with a sentence, cut", () => {
    expect(readSourceNotes({ "github-alerts": `  off\n${"x".repeat(400)}`, "Not A Key": "x", osv: "", nvd: 3 })).toEqual({
      "github-alerts": `off ${"x".repeat(296)}`,
    });
    expect(readSourceNotes({ osv: " " })).toBeNull();
    expect(readSourceNotes("off")).toBeNull();
  });
});
