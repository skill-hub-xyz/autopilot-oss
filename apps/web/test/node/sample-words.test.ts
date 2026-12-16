/**
 * The sample data is what the README's pictures and a visitor's first look show. It tells of an
 * ordinary software team, made up: plain engineering tickets on orders, invoices, projects and
 * users, under the one ticket key `ENG`.
 */
import { readFileSync, readdirSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const sample = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../src/sample");

const files = readdirSync(sample)
  .filter((name) => name.endsWith(".ts"))
  .map((name) => ({ name, text: readFileSync(path.join(sample, name), "utf8") }));

/** Whole words, any case, and their plurals. */
const WORDS = /\b(?:learner|expert|attendance|teacher|student|course|lesson|circle|payout|tutor|classroom|cohort|enrol(?:l|ment)?)s?\b/gi;

/**
 * `circle` is also a field of a held ticket (`HeldWord.circle`, from the server's types): the
 * tickets that wait for one another. As a property name it is code, not a story, so it stays.
 */
const FIELD = /\bcircle\s*:/gi;

describe("the sample data", () => {
  it("has files to read", () => {
    expect(files.length).toBeGreaterThan(10);
  });

  it("keeps to software engineering words", () => {
    const found = files.flatMap(({ name, text }) =>
      [...text.replace(FIELD, "").matchAll(WORDS)].map((match) => `${name}: ${match[0]}`),
    );
    expect(found).toEqual([]);
  });

  it("files every ticket under the one key ENG", () => {
    // Advisories and weaknesses have keys of their own: CVE, CWE, GHSA, GO, PYSEC, and ISO's dates.
    const OTHER = /^(?:CVE|CWE|GHSA|GO|PYSEC|ISO)$/;
    const keys = files.flatMap(({ name, text }) =>
      [...text.matchAll(/\b([A-Z][A-Z0-9]{1,6})-\d+\b/g)].map((match) => ({ name, key: match[1] ?? "" })),
    );
    expect(keys.some(({ key }) => key === "ENG")).toBe(true);
    expect(keys.filter(({ key }) => key !== "ENG" && !OTHER.test(key)).map(({ name, key }) => `${name}: ${key}`)).toEqual([]);
  });
});
