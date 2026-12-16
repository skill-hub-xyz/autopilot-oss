import { describe, expect, it } from "vitest";
import { filesOfDiff, unquotePath } from "../src/web/development/diff";

/**
 * Feature detail's Files changed: a pull request's diff, as GitHub gives it, read file by file.
 * Each diff here is as Git writes one.
 */

const ADDED = [
  "diff --git a/docs/contacts.md b/docs/contacts.md",
  "new file mode 100644",
  "index 0000000..6038fa0",
  "--- /dev/null",
  "+++ b/docs/contacts.md",
  "@@ -0,0 +1,3 @@",
  "+# Contacts",
  "+",
  "+One table holds every person.",
];

const MODIFIED = [
  "diff --git a/pkg/phone/phone.go b/pkg/phone/phone.go",
  "index 1111111..2222222 100644",
  "--- a/pkg/phone/phone.go",
  "+++ b/pkg/phone/phone.go",
  "@@ -10,4 +10,5 @@ func NormalizeE164(raw string) (string, error) {",
  " \ttrimmed := strings.TrimSpace(raw)",
  "-\tif trimmed == \"\" {",
  "+\tif len(trimmed) == 0 {",
  "+\t\t// Nothing to read.",
  " \t\treturn \"\", ErrEmpty",
  " \t}",
  "@@ -40,3 +41,2 @@ func digits(s string) string {",
  " \tvar b strings.Builder",
  "-\tb.Grow(len(s))",
  " \treturn b.String()",
];

const DELETED = [
  "diff --git a/old/notes.txt b/old/notes.txt",
  "deleted file mode 100644",
  "index 3333333..0000000",
  "--- a/old/notes.txt",
  "+++ /dev/null",
  "@@ -1,2 +0,0 @@",
  "-first",
  "-second",
  "\\ No newline at end of file",
];

const RENAMED = [
  "diff --git a/pkg/old.go b/pkg/new.go",
  "similarity index 90%",
  "rename from pkg/old.go",
  "rename to pkg/new.go",
  "index 4444444..5555555 100644",
  "--- a/pkg/old.go",
  "+++ b/pkg/new.go",
  "@@ -1 +1 @@",
  "-package old",
  "+package new",
];

const MOVED = [
  "diff --git a/a.txt b/b/a.txt",
  "similarity index 100%",
  "rename from a.txt",
  "rename to b/a.txt",
];

const BINARY = [
  "diff --git a/assets/logo.png b/assets/logo.png",
  "new file mode 100644",
  "index 0000000..6666666",
  "Binary files /dev/null and b/assets/logo.png differ",
];

const diffOf = (...files: string[][]) => `${files.flat().join("\n")}\n`;

describe("a pull request's diff, file by file", () => {
  it("reads each file's status, counts and hunks, in the diff's order", () => {
    const { files, cut } = filesOfDiff(diffOf(ADDED, MODIFIED, DELETED, RENAMED));
    expect(cut).toBe(false);
    expect(files.map((file) => [file.path, file.from, file.status, file.additions, file.deletions, file.binary])).toEqual([
      ["docs/contacts.md", null, "added", 3, 0, false],
      ["pkg/phone/phone.go", null, "modified", 2, 2, false],
      ["old/notes.txt", null, "deleted", 0, 2, false],
      ["pkg/new.go", "pkg/old.go", "renamed", 1, 1, false],
    ]);
    const [, modified] = files;
    expect(modified!.hunks).toEqual([
      {
        header: "@@ -10,4 +10,5 @@ func NormalizeE164(raw string) (string, error) {",
        oldStart: 10,
        newStart: 10,
        lines: MODIFIED.slice(5, 11),
      },
      { header: "@@ -40,3 +41,2 @@ func digits(s string) string {", oldStart: 40, newStart: 41, lines: MODIFIED.slice(12) },
    ]);
    // Git's note that the file had no newline at its end stays with its hunk.
    expect(files[2]!.hunks![0]!.lines).toEqual(["-first", "-second", "\\ No newline at end of file"]);
    // A count left out of a hunk's header is one line.
    expect(files[3]!.hunks).toEqual([{ header: "@@ -1 +1 @@", oldStart: 1, newStart: 1, lines: ["-package old", "+package new"] }]);
  });

  it("knows a move with no change, and a binary file, by what Git says of them", () => {
    const { files } = filesOfDiff(diffOf(MOVED, BINARY));
    expect(files).toEqual([
      { path: "b/a.txt", from: "a.txt", status: "renamed", additions: 0, deletions: 0, binary: false, hunks: [] },
      { path: "assets/logo.png", from: null, status: "added", additions: 0, deletions: 0, binary: true, hunks: [] },
    ]);
  });

  it("reads a path with spaces, and a quoted one with letters that are not ASCII", () => {
    const spaced = [
      "diff --git a/docs/my notes.md b/docs/my notes.md",
      "index 7777777..8888888 100644",
      "--- a/docs/my notes.md\t",
      "+++ b/docs/my notes.md\t",
      "@@ -1 +1 @@",
      "-old",
      "+new",
    ];
    const quoted = [
      'diff --git "a/docs/caf\\303\\251.md" "b/docs/caf\\303\\251.md"',
      "new file mode 100644",
      "index 0000000..9999999",
      "--- /dev/null",
      '+++ "b/docs/caf\\303\\251.md"',
      "@@ -0,0 +1 @@",
      "+bonjour",
    ];
    const binarySpaced = ["diff --git a/my logo.png b/my logo.png", "index 1..2 100644", "Binary files a/my logo.png and b/my logo.png differ"];
    const { files } = filesOfDiff(diffOf(spaced, quoted, binarySpaced));
    expect(files.map((file) => file.path)).toEqual(["docs/my notes.md", "docs/café.md", "my logo.png"]);
    expect(unquotePath('"tab\\there \\"quoted\\""')).toBe('tab\there "quoted"');
    expect(unquotePath("plain name")).toBe("plain name");
  });

  it("keeps an unchanged empty line whose space was lost, and passes over what is not Git's", () => {
    const trimmed = [
      "diff --git a/a.txt b/a.txt",
      "index 1..2 100644",
      "--- a/a.txt",
      "+++ b/a.txt",
      "@@ -1,3 +1,3 @@",
      " one",
      "",
      "-three",
      "+3",
    ];
    const { files } = filesOfDiff(["From the mail: not a diff line", ...trimmed, "trailing words"].join("\n"));
    expect(files).toHaveLength(1);
    expect(files[0]!.hunks![0]!.lines).toEqual([" one", " ", "-three", "+3"]);
  });

  it("leaves out the lines of a file too large for what is left, and keeps the rest", () => {
    const big = [
      "diff --git a/big.sql b/big.sql",
      "new file mode 100644",
      "--- /dev/null",
      "+++ b/big.sql",
      "@@ -0,0 +1,200 @@",
      ...Array.from({ length: 200 }, (_, i) => `+INSERT INTO t VALUES (${i});`),
    ];
    const { files, cut } = filesOfDiff(diffOf(big, ADDED), 2_000);
    expect(cut).toBe(true);
    expect(files.map((file) => [file.path, file.additions, file.hunks === null])).toEqual([
      ["big.sql", 200, true],
      ["docs/contacts.md", 3, false],
    ]);
  });

  it("reads an empty diff as no files", () => {
    expect(filesOfDiff("")).toEqual({ files: [], cut: false });
  });
});
