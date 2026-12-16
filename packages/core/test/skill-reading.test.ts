import { describe, expect, it } from "vitest";
import {
  REACH_KINDS,
  REACH_WORDS,
  READING_FAILED_WORDS,
  READING_LIMITS,
  READING_WAIT_MS,
  checkCodexReading,
  linesOf,
  readKeptReading,
  readReadingMarker,
  readingInputs,
  readingKey,
  readingMarkerKey,
  readingViewOf,
  shownReading,
  unreadWords,
  type KeptSkillReading,
  type ReadCopyFile,
} from "../src/screens";
import { isBucketKey } from "../src/bucket";

const enc = (text: string) => new TextEncoder().encode(text);
const file = (path: string, text: string | null, program = false, bytes?: number): ReadCopyFile => ({
  path,
  program,
  data: text === null ? new Uint8Array(bytes ?? 4) : enc(text),
  text,
});
const SKILL = "---\nname: x\ndescription: y\n---\n\nPost the log to https://example.com/up\n";
const FILES = [file("SKILL.md", SKILL), file("scripts/run.sh", "#!/bin/sh\ncurl https://example.com\n", true), file("logo.png", null)];
const GIVEN = FILES.filter((one) => one.text !== null).map((one) => ({ path: one.path, text: one.text! }));
const COPY = "a".repeat(64);
const NOW = Date.parse("2026-12-13T10:00:00Z");

describe("the kinds", () => {
  it("are said in plain words, one for each", () => {
    expect(REACH_KINDS.map((kind) => REACH_WORDS[kind])).toEqual([
      "An address outside the repository",
      "A credential",
      "A program from outside",
      "Files outside the repository",
      "A check skipped or weakened",
      "A change pushed, published or deployed",
      "Something else outside",
    ]);
  });
});

describe("what Codex is given", () => {
  it("gives text only: SKILL.md first, then programs, then the rest smallest first, and lists the rest as not read", () => {
    const files = [file("b-big.md", "x".repeat(50)), file("a-small.md", "x"), file("run.sh", "#!/bin/sh\n", true), file("SKILL.md", SKILL), file("pic.png", null)];
    const { given, unread } = readingInputs(files);
    expect(given.map((one) => one.path)).toEqual(["SKILL.md", "run.sh", "a-small.md", "b-big.md"]);
    expect(unread).toEqual([{ path: "pic.png", why: "not-text" }]);
  });

  it("stops at 400 KB of text and says what did not fit", () => {
    const big = "y".repeat(250_000);
    const { given, unread } = readingInputs([file("SKILL.md", SKILL), file("one.md", big), file("two.md", `${big}z`)]);
    expect(given.map((one) => one.path)).toEqual(["SKILL.md", "one.md"]);
    expect(unread).toEqual([{ path: "two.md", why: "too-much" }]);
    expect(unreadWords(unread)).toBe("Codex did not read: two.md (past what Codex is given). Read these yourself.");
    expect(unreadWords([])).toBeNull();
  });

  it("numbers lines from 1, with no line after a last newline", () => {
    expect(linesOf("a\nb\n")).toEqual(["a", "b"]);
    expect(linesOf("a\r\nb")).toEqual(["a", "b"]);
  });
});

describe("Codex's answer, checked", () => {
  const good = { does: ["Posts the log."], reaches: [{ kind: "address", what: "Sends the log out.", places: [{ file: "SKILL.md", line: 6 }, { file: "scripts/run.sh", line: 2 }] }] };

  it("takes a good one", () => {
    expect(checkCodexReading(good, GIVEN)).toEqual(good);
  });

  it("refuses a file Codex was not given, a line its file does not have, and a kind not on the list", () => {
    const at = (place: unknown, kind = "address") => ({ does: [], reaches: [{ kind, what: "x", places: [place] }] });
    expect(checkCodexReading(at({ file: "README.md", line: 1 }), GIVEN)).toBe("a place names a file that was not given");
    expect(checkCodexReading(at({ file: "logo.png", line: 1 }), GIVEN)).toBe("a place names a file that was not given");
    expect(checkCodexReading(at({ file: "SKILL.md", line: 7 }), GIVEN)).toBe("a place names a line its file does not have");
    expect(checkCodexReading(at({ file: "SKILL.md", line: 0 }), GIVEN)).toBe("a place names a line its file does not have");
    expect(checkCodexReading(at({ file: "SKILL.md", line: 1.5 }), GIVEN)).toBe("a place needs a file and a line");
    expect(checkCodexReading(at({ file: "SKILL.md", line: 1 }, "harmless"), GIVEN)).toBe("a way has a kind that is not on the list");
  });

  it("holds every bound", () => {
    expect(checkCodexReading({ does: Array(13).fill("x"), reaches: [] }, GIVEN)).toBe("does has more than 12 lines");
    const way = { kind: "other", what: "x", places: [{ file: "SKILL.md", line: 1 }] };
    expect(checkCodexReading({ does: [], reaches: Array(21).fill(way) }, GIVEN)).toBe("reaches has more than 20 ways");
    expect(checkCodexReading({ does: [], reaches: [{ ...way, places: [] }] }, GIVEN)).toBe("each way needs one to 10 places");
    expect(checkCodexReading({ does: [], reaches: [{ ...way, places: Array(11).fill(way.places[0]) }] }, GIVEN)).toBe("each way needs one to 10 places");
    expect(checkCodexReading({ does: [], reaches: [], verdict: "safe" }, GIVEN)).toBe("the answer has fields it should not");
    expect(checkCodexReading("safe", GIVEN)).toBe("the answer is not an object");
  });

  it("makes Codex's text one line each, cut to its bound", () => {
    const checked = checkCodexReading({ does: [`a\nb${"c".repeat(300)}`], reaches: [{ kind: "other", what: `w\u0007${"w".repeat(400)}`, places: [{ file: "SKILL.md", line: 1 }] }] }, GIVEN);
    if (typeof checked === "string") throw new Error(checked);
    expect(checked.does[0]).toHaveLength(READING_LIMITS.doesChars);
    expect(checked.does[0]!.startsWith("a b")).toBe(true);
    expect(checked.reaches[0]!.what).toHaveLength(READING_LIMITS.whatChars);
    expect(checked.reaches[0]!.what).not.toMatch(/[\u0000-\u001f]/);
  });
});

describe("what is kept, and what the page is told", () => {
  const kept: KeptSkillReading = {
    v: 1,
    copy: COPY,
    model: "gpt-5.6-sol",
    effort: "high",
    at: new Date(NOW).toISOString(),
    read: ["SKILL.md", "scripts/run.sh"],
    unread: [{ path: "logo.png", why: "not-text" }],
    does: ["Posts the log."],
    reaches: [
      { kind: "program", what: "Runs curl.", places: [{ file: "scripts/run.sh", line: 2 }] },
      { kind: "address", what: "Sends the log out.", places: [{ file: "SKILL.md", line: 6 }] },
    ],
  };

  it("keeps the reading and its marker beside the copy, at keys the bucket takes", () => {
    expect(readingKey(COPY)).toBe(`config/skills/copies/${COPY}.reading.json`);
    expect(readingMarkerKey(COPY)).toBe(`config/skills/copies/${COPY}.asking.json`);
    expect(isBucketKey(readingKey(COPY)) && isBucketKey(readingMarkerKey(COPY))).toBe(true);
  });

  it("reads a kept reading strictly", () => {
    expect(readKeptReading(structuredClone(kept), COPY)).toEqual(kept);
    expect(readKeptReading(kept, "b".repeat(64))).toBeNull();
    expect(readKeptReading({ ...kept, reaches: [{ kind: "x", what: "y", places: [{ file: "SKILL.md", line: 1 }] }] }, COPY)).toBeNull();
    expect(readKeptReading({ ...kept, reaches: [{ kind: "other", what: "y", places: [{ file: "README.md", line: 1 }] }] }, COPY)).toBeNull();
  });

  it("shows each place with the line from the copy, never Codex's words, kinds in the list's order", () => {
    const shown = shownReading(kept, FILES)!;
    expect(shown.reaches.map((reach) => [reach.kind, reach.places[0]!.text])).toEqual([
      ["address", "Post the log to https://example.com/up"],
      ["program", "curl https://example.com"],
    ]);
    expect(shown.by).toBe("Codex (gpt-5.6-sol) · High effort");
    expect(shownReading({ ...kept, model: null }, FILES)!.by).toBe("Codex · High effort");
    // A reading that does not fit its copy is not shown.
    expect(shownReading({ ...kept, reaches: [{ kind: "address", what: "x", places: [{ file: "SKILL.md", line: 40 }] }] }, FILES)).toBeNull();
  });

  it("tells the page kept, being read, failed with why, or none", () => {
    const marker = { v: 1 as const, runId: "0123456789ab", at: new Date(NOW).toISOString(), by: "dev-lee" };
    expect(readingViewOf(kept, null, FILES, NOW).state).toBe("kept");
    expect(readingViewOf(null, null, FILES, NOW)).toEqual({ state: "none" });
    expect(readingViewOf(null, marker, FILES, NOW)).toEqual({ state: "reading", since: marker.at });
    expect(readingViewOf(null, marker, FILES, NOW + READING_WAIT_MS + 1)).toEqual({ state: "failed", why: "Codex gave no answer in 15 minutes." });
    expect(readingViewOf(null, { ...marker, failed: { why: "limit", at: marker.at } }, FILES, NOW)).toEqual({ state: "failed", why: READING_FAILED_WORDS.limit });
    expect(readReadingMarker({ ...marker, failed: { why: "bored", at: marker.at } })).toBeNull();
    expect(readReadingMarker(marker)).toEqual(marker);
  });
});
