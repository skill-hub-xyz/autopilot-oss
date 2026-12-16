import { describe, expect, it } from "vitest";
import { BUCKET_KEY_LENGTH, bucketKeyPart, bucketKeyPartWithin, isBucketKey } from "../src/bucket";
import { pullCheckBranchKey } from "../src/security";

/**
 * The bucket's keys: one rule for what is a key, and how a name from outside (a branch, a
 * repository) is made part of one. The check on a pull request once kept its result at a key
 * with "%2F" in it, which the object store refuses, so no check was ever kept.
 */
describe("a key of the bucket", () => {
  it("is in one of the three folders, of plain characters", () => {
    expect(isBucketKey("config/security/pulls/4711/0123456789ab.json")).toBe(true);
    expect(isBucketKey("transcripts/sessions/0123456789ab/pending.json")).toBe(true);
    // A coding run's settings, read once as it starts (the control function's claude-choice.ts).
    expect(isBucketKey("transcripts/sessions/0123456789ab/settings.json")).toBe(true);
    expect(isBucketKey("drafts/a_b-c.d/e.json")).toBe(true);
  });

  it("is refused with a percent sign, a space, two dots, an empty part or another folder", () => {
    expect(isBucketKey("config/security/pulls/branches/acme/shop/autopilot%2Feng-9.json")).toBe(false);
    expect(isBucketKey("config/a b.json")).toBe(false);
    expect(isBucketKey("config/../x.json")).toBe(false);
    expect(isBucketKey("config//x.json")).toBe(false);
    expect(isBucketKey("secrets/x.json")).toBe(false);
    expect(isBucketKey("config/")).toBe(false);
    expect(isBucketKey(`config/${"a".repeat(BUCKET_KEY_LENGTH + 1)}`)).toBe(false);
    expect(isBucketKey(null)).toBe(false);
  });
});

describe("a name as a part of a key", () => {
  it("keeps letters, digits and dashes, and writes every other byte in hex", () => {
    expect(bucketKeyPart("autopilot/eng-9")).toBe("autopilot_2feng-9");
    expect(bucketKeyPart("a_b.c")).toBe("a_5fb_2ec");
    expect(bucketKeyPart("ü")).toBe("_c3_bc");
    expect(bucketKeyPart("")).toBe("");
  });

  it("never makes the same part of two names", () => {
    const names = ["a/b", "a_2fb", "a%2Fb", "a.b", "a..b", "a b", "A/B", "a//b", "a/b/"];
    expect(new Set(names.map(bucketKeyPart)).size).toBe(names.length);
    for (const name of names) expect(bucketKeyPart(name)).toMatch(/^[A-Za-z0-9_-]*$/);
  });

  it("is cut to a length, and two long names with the same start still differ", () => {
    expect(bucketKeyPartWithin("autopilot/eng-9", 40)).toBe("autopilot_2feng-9");
    expect(bucketKeyPartWithin("", 40)).toBe("_");
    const one = bucketKeyPartWithin(`${"a".repeat(80)}-one`, 40);
    const two = bucketKeyPartWithin(`${"a".repeat(80)}-two`, 40);
    expect(one).toHaveLength(40);
    expect(two).toHaveLength(40);
    expect(one).not.toBe(two);
    expect(one).toMatch(/^a+__[0-9a-f]{8}$/);
  });
});

describe("where a branch's newest check is kept", () => {
  it("is a key the bucket takes, for one of Autopilot's branches", () => {
    const key = pullCheckBranchKey("Acme/API", "autopilot/eng-651-upgrade-github-com-andybalholm-brotli-to");
    expect(key).toBe("config/security/pulls/branches/acme/api/autopilot_2feng-651-upgrade-github-com-andybalholm-brotli-to.json");
    expect(isBucketKey(key)).toBe(true);
  });

  it("is a key the bucket takes whatever the branch and the repository are named", () => {
    const repos = ["acme/shop", `${"o".repeat(39)}/${"n".repeat(100)}`, "acme/a..b", "acme/.github", "no-slash", ""];
    const branches = [
      `autopilot/eng-1-${"x".repeat(84)}`,
      "feature/Über@1..2",
      "a//b",
      "release/2028.01",
      "%2F",
      "x".repeat(300),
      "",
    ];
    const keys = new Set<string>();
    for (const repo of repos) {
      for (const branch of branches) {
        const key = pullCheckBranchKey(repo, branch);
        expect(isBucketKey(key), `${repo} ${branch}: ${key}`).toBe(true);
        keys.add(key);
      }
    }
    // No two of them share a key.
    expect(keys.size).toBe(repos.length * branches.length);
  });

  it("differs for branches that differ only in how a slash is written", () => {
    expect(pullCheckBranchKey("acme/shop", "autopilot/eng-9")).not.toBe(pullCheckBranchKey("acme/shop", "autopilot%2Feng-9"));
    expect(pullCheckBranchKey("acme/shop", "autopilot/eng-9")).not.toBe(pullCheckBranchKey("acme/shop", "autopilot_2feng-9"));
  });
});
