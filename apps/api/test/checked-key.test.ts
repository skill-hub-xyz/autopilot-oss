import { describe, expect, it } from "vitest";
import { bucketKeyPart } from "@autopilot/core";
import { STAMP_KEY } from "../src/stamp";
import { draftKey } from "../src/web/tickets/record";
import { pendingKey } from "../src/web/runs/sessions";
import { checkedKey, taggedObjects } from "./world";

/**
 * Every stand-in for the bucket in these tests checks its keys with checkedKey, because the real
 * bucket refuses a key that is not one of its own. A stand-in that took any key once hid a
 * feature that kept a record under a branch's raw name: the bucket refused it in production.
 */
describe("a stand-in for the bucket", () => {
  it("takes the keys Autopilot builds, in each of the bucket's folders", () => {
    for (const key of [
      STAMP_KEY,
      "config/claude/ENG-42.json",
      draftKey("d0123456789ab"),
      pendingKey("0123456789ab"),
      `config/security/pulls/branches/acme/shop/${bucketKeyPart("autopilot/eng-9")}.json`,
    ]) {
      expect(checkedKey(key)).toBe(key);
    }
  });

  it("refuses a key the bucket refuses: made up, outside its folders, or built from a raw name", async () => {
    for (const key of [
      "k",
      "a/b.json",
      "stamp.json",
      "config/security/pulls/branches/acme/shop/autopilot%2Feng-9.json",
      "config/posts/ENG 42.json",
      "config/../drafts/x.json",
      "config//pause.json",
    ]) {
      expect(() => checkedKey(key), key).toThrow("Not a key Autopilot uses");
    }
    const objects = taggedObjects();
    await expect(objects.putJsonIf("a/b.json", {}, { ifNoneMatch: "*" })).rejects.toThrow("Not a key Autopilot uses");
    expect(objects.saved.size).toBe(0);
  });
});
