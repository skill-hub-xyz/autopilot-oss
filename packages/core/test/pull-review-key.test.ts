import { describe, expect, it } from "vitest";
import { isBucketKey } from "../src/bucket";
import { pullReviewKey } from "../src/review-findings";

describe("where a pull request's code review is kept", () => {
  it("is a key the bucket takes, for any repository's name", () => {
    expect(pullReviewKey({ owner: "acme", name: "api" }, 12)).toBe("config/skills/reviews/acme/api/12.json");
    const names = [
      { owner: "acme", name: "my..repo" },
      { owner: "acme", name: ".github" },
      { owner: "a".repeat(39), name: "b".repeat(100) },
      { owner: "Acme_Corp", name: "web.app" },
      { owner: "acme", name: "" },
    ];
    for (const repo of names) expect(isBucketKey(pullReviewKey(repo, 123456))).toBe(true);
    // Two names never share a key.
    expect(pullReviewKey({ owner: "acme", name: "web.app" }, 1)).not.toBe(pullReviewKey({ owner: "acme", name: "web_app" }, 1));
  });
});
