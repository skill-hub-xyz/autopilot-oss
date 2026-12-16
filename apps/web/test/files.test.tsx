// @vitest-environment jsdom
import { afterEach, describe, expect, it } from "vitest";
import { FILES_VIEWED_KEPT, FILES_VIEWED_KEY, keepViewedFiles, viewedFiles } from "../src/api/client";
import type { DiffFile, PullFiles } from "../src/api/types";
import { fileTree, filesOf, numbered, squares, type TreeNode } from "../src/screens/feature/files";
import { resetBrowser } from "./support";

afterEach(() => {
  resetBrowser();
});

const file = (path: string, status: DiffFile["status"] = "modified"): DiffFile => ({
  path,
  from: null,
  status,
  additions: 1,
  deletions: 0,
  binary: false,
  hunks: [],
});

const pull = (name: string, number: number, paths: string[]): PullFiles => ({
  repo: "backend",
  pull: { repo: `example-org/${name}`, number, url: `https://example.com/pull/${number}`, state: "open" },
  headSha: "a".repeat(40),
  files: paths.length,
  additions: paths.length,
  deletions: 0,
  changed: paths.map((path) => file(path)),
  tooLarge: false,
});

/** A tree as lines, each indented by its depth. */
function drawn(nodes: readonly TreeNode[], depth = 0): string[] {
  return nodes.flatMap((node) => [
    `${"  ".repeat(depth)}${node.name}${node.kind === "folder" ? "/" : ""}`,
    ...(node.kind === "folder" ? drawn(node.children, depth + 1) : []),
  ]);
}

describe("Files changed's tree", () => {
  it("puts folders before files, each by name, and folds a chain of lone folders into one row", () => {
    const tree = fileTree([
      pull("backend", 118, [
        "auth/internal/handlers/login.go",
        "auth/internal/handlers/login_test.go",
        "README.md",
        "migrations/10_roles.sql",
        "migrations/9_users.sql",
        "auth/token.go",
      ]),
    ]);
    // One pull request: its files are the top of the tree.
    expect(drawn(tree)).toEqual([
      "auth/",
      "  internal/handlers/",
      "    login.go",
      "    login_test.go",
      "  token.go",
      "migrations/",
      "  9_users.sql",
      "  10_roles.sql",
      "README.md",
    ]);
    expect(filesOf(tree).map((node) => node.file.path)).toEqual([
      "auth/internal/handlers/login.go",
      "auth/internal/handlers/login_test.go",
      "auth/token.go",
      "migrations/9_users.sql",
      "migrations/10_roles.sql",
      "README.md",
    ]);
  });

  it("gives each pull request a node of its own when there are several, and filters by path", () => {
    const pulls = [pull("api", 118, ["auth/internal/handlers/login.go", "go.mod"]), pull("web", 14, ["src/login/Login.tsx"])];
    expect(drawn(fileTree(pulls))).toEqual([
      "api #118/",
      "  auth/internal/handlers/",
      "    login.go",
      "  go.mod",
      "web #14/",
      "  src/login/",
      "    Login.tsx",
    ]);
    expect(drawn(fileTree(pulls, "  LOGIN "))).toEqual([
      "api #118/",
      "  auth/internal/handlers/",
      "    login.go",
      "web #14/",
      "  src/login/",
      "    Login.tsx",
    ]);
    expect(drawn(fileTree(pulls, "go.mod"))).toEqual(["api #118/", "  go.mod"]);
    expect(fileTree(pulls, "nothing")).toEqual([]);
  });

  it("draws nothing of a pull request whose changes GitHub did not give", () => {
    expect(fileTree([{ ...pull("web", 14, []), changed: null }])).toEqual([]);
  });
});

describe("a hunk's lines", () => {
  it("are numbered from its header, before and after; Git's note has no number", () => {
    const lines = numbered({
      header: "@@ -10,4 +10,4 @@",
      oldStart: 10,
      newStart: 10,
      lines: [" same", "-gone", "+new", "+newer", " after", "-last", "\\ No newline at end of file"],
    });
    expect(lines.map((line) => [line.kind, line.old, line.new, line.text])).toEqual([
      ["context", 10, 10, "same"],
      ["del", 11, null, "gone"],
      ["add", null, 11, "new"],
      ["add", null, 12, "newer"],
      ["context", 12, 13, "after"],
      ["del", 13, null, "last"],
      ["note", null, null, "No newline at end of file"],
    ]);
  });
});

describe("the five squares", () => {
  it("share out the lines added and removed, as GitHub draws them", () => {
    expect(squares(0, 0)).toEqual(["none", "none", "none", "none", "none"]);
    expect(squares(13, 0)).toEqual(["add", "add", "add", "add", "add"]);
    expect(squares(0, 8)).toEqual(["del", "del", "del", "del", "del"]);
    expect(squares(5, 3)).toEqual(["add", "add", "add", "del", "del"]);
    expect(squares(1, 1)).toEqual(["add", "del", "none", "none", "none"]);
    expect(squares(2, 0)).toEqual(["add", "add", "none", "none", "none"]);
    // A side with any line shows, however few.
    expect(squares(1, 1000)).toEqual(["add", "del", "del", "del", "del"]);
    expect(squares(1000, 1)).toEqual(["add", "add", "add", "add", "del"]);
  });
});

describe("the files marked Viewed", () => {
  const AT = (n: number) => `example-org/backend#${n}@${"a".repeat(40)}`;

  it("are kept for each pull request at its head commit", () => {
    expect(viewedFiles(AT(1))).toEqual([]);
    keepViewedFiles(AT(1), ["a.go", "b.go"]);
    keepViewedFiles(AT(2), ["c.go"]);
    expect(viewedFiles(AT(1))).toEqual(["a.go", "b.go"]);
    expect(viewedFiles(AT(2))).toEqual(["c.go"]);
    // None left: the pull request is not kept at all.
    keepViewedFiles(AT(1), []);
    expect(JSON.parse(window.localStorage.getItem(FILES_VIEWED_KEY) ?? "null")).toEqual({ [AT(2)]: ["c.go"] });
  });

  it("are kept for the last pull requests marked, and read as none when what is kept is not theirs", () => {
    for (let n = 0; n < FILES_VIEWED_KEPT + 5; n++) keepViewedFiles(AT(n), ["x.go"]);
    const kept = Object.keys(JSON.parse(window.localStorage.getItem(FILES_VIEWED_KEY) ?? "{}") as object);
    expect(kept).toHaveLength(FILES_VIEWED_KEPT);
    expect(viewedFiles(AT(0))).toEqual([]);
    expect(viewedFiles(AT(FILES_VIEWED_KEPT + 4))).toEqual(["x.go"]);
    window.localStorage.setItem(FILES_VIEWED_KEY, "{not json");
    expect(viewedFiles(AT(1))).toEqual([]);
    window.localStorage.setItem(FILES_VIEWED_KEY, JSON.stringify({ [AT(1)]: ["ok.go", 7, null] }));
    expect(viewedFiles(AT(1))).toEqual(["ok.go"]);
  });
});
