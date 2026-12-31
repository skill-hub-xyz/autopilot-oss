import { describe, expect, it } from "vitest";
import { countWords, isUploadsUrl, readTicketFilesAnswer, ticketFilesOf } from "../src/ticket-files";

/** A ticket's pictures and files (ticket-files.ts): which addresses are Linear's uploads, and what the worker takes. */

describe("Linear's uploads", () => {
  it("are https addresses on the uploads host itself, with no port and no credentials", () => {
    expect(isUploadsUrl("https://uploads.linear.app/org/a/b?signature=x")).toBe(true);
    for (const url of [
      "http://uploads.linear.app/org/a/b",
      "https://uploads.linear.app:8443/org/a/b",
      "https://user:pass@uploads.linear.app/org/a/b",
      "https://uploads.linear.app.example.com/org/a/b",
      "https://evil.example/uploads.linear.app/org/a/b",
      "https://linear.app/org/a/b",
      "not an address",
    ]) {
      expect(isUploadsUrl(url), url).toBe(false);
    }
  });

  it("are found in the text's order, then the attachments', each once, and other links are left alone", () => {
    const up = (id: string) => `https://uploads.linear.app/o/${id}/${id}?signature=s`;
    const files = ticketFilesOf(`[Figma](https://figma.com/x) ![a.png](${up("1")}) ${up("2")}. ![b](${up("1")})`, [
      { title: "c.pdf", url: up("3") },
      { title: "the pull request", url: "https://github.com/acme/web/pull/1" },
      { title: "again", url: up("2") },
    ]);
    expect(files.map((one) => [one.name, one.kind, one.from])).toEqual([
      ["a.png", "picture", "text"],
      ["2", "file", "text"],
      ["c.pdf", "file", "attachment"],
    ]);
  });
});

describe("the control function's answer, as the worker reads it", () => {
  it("keeps only addresses on the uploads host, and a refusal as words", () => {
    const said = readTicketFilesAnswer({
      key: "ENG-1",
      files: [
        { name: "a.png", kind: "picture", from: "text", url: "https://uploads.linear.app/o/a/a?signature=s" },
        { name: "b.png", kind: "picture", from: "text", url: "https://example.com/b.png" },
        { name: "c\nd.zip", kind: "file", from: "attachment", url: "https://uploads.linear.app/o/c/c" },
      ],
      left: ["e.png", 3],
    });
    expect(said).toEqual({
      key: "ENG-1",
      files: [
        { name: "a.png", kind: "picture", from: "text", url: "https://uploads.linear.app/o/a/a?signature=s" },
        { name: "c d.zip", kind: "file", from: "attachment", url: "https://uploads.linear.app/o/c/c" },
      ],
      left: ["e.png"],
    });
    expect(readTicketFilesAnswer({ refused: "no" })).toEqual({ refused: "no" });
    expect(() => readTicketFilesAnswer({})).toThrow();
  });

  it("counts in words", () => {
    expect(countWords(9, 1)).toBe("9 pictures and 1 file");
    expect(countWords(1, 0)).toBe("1 picture");
    expect(countWords(0, 2)).toBe("2 files");
  });
});
