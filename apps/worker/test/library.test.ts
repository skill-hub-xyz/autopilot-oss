import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { LIBRARY_DIR, libraryDirOf, readManifest, readRubric } from "../src/library";

/** The library as this commit has it: what the image carries. */
const REAL = fileURLToPath(new URL("../../../skills", import.meta.url));

const made: string[] = [];
afterEach(() => {
  for (const dir of made.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("Autopilot's library in the worker", () => {
  it("is in the image's folder unless the environment says otherwise", () => {
    expect(libraryDirOf({})).toBe(LIBRARY_DIR);
    expect(libraryDirOf({ AUTOPILOT_SKILLS_DIR: "/tmp/x" })).toBe("/tmp/x");
  });

  it("gives each reviewing role of ap-feature its rubric", async () => {
    const manifest = await readManifest(REAL, "ap-feature");
    expect(typeof manifest).toBe("object");
    expect(await readRubric(REAL, "ap-feature", "planReviewer")).toMatch(/^# Review of a plan/);
    expect(await readRubric(REAL, "ap-feature", "codeReviewer")).toMatch(/<autopilot-review>/);
  });

  it("gives nothing for a skill it does not have, a name that is not a library skill's, or a link", async () => {
    expect(await readManifest(REAL, "ap-nothing")).toBe("the library has no such skill");
    expect(await readManifest(REAL, "../skills")).toBe("not a library skill's name");
    expect(await readRubric(REAL, "team-task", "codeReviewer")).toBeNull();

    const dir = mkdtempSync(path.join(tmpdir(), "library-"));
    made.push(dir);
    mkdirSync(path.join(dir, "ap-linked", "reviewers"), { recursive: true });
    writeFileSync(
      path.join(dir, "ap-linked", "autopilot.json"),
      JSON.stringify({ v: 1, name: "ap-linked", summary: "x", suits: ["bug"], roles: { codeReviewer: "reviewers/code.md" }, placeholders: [] }),
    );
    symlinkSync("/etc/hosts", path.join(dir, "ap-linked", "reviewers", "code.md"));
    expect(await readRubric(dir, "ap-linked", "codeReviewer")).toBeNull();
    expect(await readRubric(dir, "ap-linked", "planReviewer")).toBeNull();
  });
});
