/**
 * The Usage page says how each agent is paid from the answer's sign-ins alone (core's
 * usage-view.ts): never from a constant that says how a company is paid.
 */
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const usage = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../src/screens/usage");

describe("the Usage page's code", () => {
  it("reads how a company is paid from nothing but the answer", () => {
    for (const name of ["UsagePage.tsx", "usage-charts.tsx", "format.ts"]) {
      const source = readFileSync(path.join(usage, name), "utf8");
      expect([name, source]).not.toEqual([name, expect.stringMatching(/\b(paidOf|paidWords|paidHelp|pricesWords|companyCostWords|claudeBilling|costMissingHelp)\b|\.paid\b|\.billing\b/)]);
    }
  });
});
