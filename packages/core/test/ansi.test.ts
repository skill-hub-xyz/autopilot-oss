import { describe, expect, it } from "vitest";
import { cleanKeepingColour, colourPieces, cutColour, keepColour, plainText } from "../src/ansi";

const E = "\u001b";

describe("keepColour", () => {
  it("keeps colour codes and drops every other control sequence", () => {
    expect(keepColour(`${E}[31mred${E}[0m`)).toBe(`${E}[31mred${E}[0m`);
    expect(keepColour(`${E}[2K${E}[1Gdone`)).toBe("done");
    expect(keepColour(`${E}]0;title${E}\\after`)).toBe("after");
    expect(keepColour(`${E}]0;title\u0007after`)).toBe("after");
    expect(keepColour(`${E}]8;;https://example.com${E}\\link${E}]8;;${E}\\ text`)).toBe("link text");
    expect(keepColour(`${E}(Bplain${E}7`)).toBe("plain");
    expect(keepColour(`${E}[?25lhidden cursor${E}[?25h`)).toBe("hidden cursor");
    expect(keepColour(`${E}[38;2;255;0;0mrgb`)).toBe(`${E}[38;2;255;0;0mrgb`);
    expect(keepColour(`${E}[38:5:208mcolon`)).toBe(`${E}[38:5:208mcolon`);
  });

  it("drops a sequence that is not finished, and control characters, but keeps tabs", () => {
    expect(keepColour(`a${E}`)).toBe("a");
    expect(keepColour(`a${E}[31`)).toBe("a");
    expect(keepColour(`a${E}]0;never ends`)).toBe("a");
    expect(keepColour("bell\u0007 nul\u0000 tab\tkept \u0085c1")).toBe("bell nul tab\tkept c1");
  });

  it("drops bidirectional overrides, which can show words out of order", () => {
    expect(keepColour("a‮cba‬ b⁦c⁩")).toBe("acba bc");
  });

  it("keeps what a progress bar shows last", () => {
    expect(keepColour("10%\r50%\r100%")).toBe("100%");
    expect(keepColour("done\r")).toBe("done");
    expect(keepColour("\r")).toBe("");
  });

  it("is idempotent", () => {
    const raw = `${E}[1m${E}[31mx${E}]0;t${E}\\\ry${E}[0m`;
    expect(keepColour(keepColour(raw))).toBe(keepColour(raw));
  });
});

describe("plainText and cleanKeepingColour", () => {
  it("gives the words alone", () => {
    expect(plainText(`${E}[90m 105 |${E}[39m x`)).toBe(" 105 | x");
  });

  it("keeps colour when the plain text holds no credential", () => {
    const clean = (text: string) => text.replace(/ghp_[A-Za-z0-9]+/g, "[redacted]");
    expect(cleanKeepingColour(`${E}[32mok${E}[0m`, clean)).toBe(`${E}[32mok${E}[0m`);
  });

  it("finds a credential that colour codes split, and drops the line's colour", () => {
    const clean = (text: string) => text.replace(/ghp_[A-Za-z0-9]+/g, "[redacted]");
    const split = `token ${E}[31mghp_abc${E}[0mdef123`;
    expect(clean(split)).toBe(split.replace("ghp_abc", "[redacted]"));
    expect(cleanKeepingColour(split, clean)).toBe("token [redacted]");
  });
});

describe("cutColour", () => {
  it("counts only what shows and never cuts a code in two", () => {
    const line = `${E}[31mabcdef${E}[0m`;
    expect(cutColour(line, 10)).toBe(line);
    expect(cutColour(line, 4)).toBe(`${E}[31mabc…`);
    expect(plainText(cutColour(line, 4))).toBe("abc…");
    expect(cutColour("abc", 0)).toBe("");
  });

  it("never cuts a pair of surrogates in two", () => {
    expect(cutColour("😀😀😀", 3)).toBe("😀😀…");
  });
});

describe("colourPieces", () => {
  it("styles the pieces and joins neighbours that look the same", () => {
    expect(colourPieces(`a${E}[1;31mb${E}[31mc${E}[0md`)).toEqual([
      { text: "a", style: null },
      { text: "bc", style: { bold: true, fg: 1 } },
      { text: "d", style: null },
    ]);
  });

  it("reads bright, 256 and RGB colours, with semicolons or colons", () => {
    expect(colourPieces(`${E}[90mx`)[0]!.style).toEqual({ fg: 8 });
    expect(colourPieces(`${E}[103mx`)[0]!.style).toEqual({ bg: 11 });
    expect(colourPieces(`${E}[38;5;208mx`)[0]!.style).toEqual({ fg: 208 });
    expect(colourPieces(`${E}[48;2;0;128;255mx`)[0]!.style).toEqual({ bg: "#0080ff" });
    expect(colourPieces(`${E}[38:2::255:0:16mx`)[0]!.style).toEqual({ fg: "#ff0010" });
    expect(colourPieces(`${E}[38:5:12mx`)[0]!.style).toEqual({ fg: 12 });
  });

  it("passes over colours out of range and codes it does not know", () => {
    expect(colourPieces(`${E}[38;5;300mx`)[0]!.style).toBeNull();
    expect(colourPieces(`${E}[38;2;1;2mx`)[0]!.style).toBeNull();
    expect(colourPieces(`${E}[53;4:3mx`)[0]!.style).toEqual({ underline: true });
  });

  it("turns each attribute off again", () => {
    const pieces = colourPieces(`${E}[1;2;3;4;7;9;31;42ma${E}[22;23;24;27;29;39;49mb`);
    expect(pieces[0]!.style).toEqual({ bold: true, dim: true, italic: true, underline: true, inverse: true, strike: true, fg: 1, bg: 2 });
    expect(pieces[1]).toEqual({ text: "b", style: null });
  });

  it("treats an empty code, and an empty part, as a reset", () => {
    expect(colourPieces(`${E}[31ma${E}[mb`)[1]).toEqual({ text: "b", style: null });
    expect(colourPieces(`${E}[31ma${E}[;1mb`)[1]).toEqual({ text: "b", style: { bold: true } });
  });

  it("shows what the screenshot showed as codes as colour: a Jest diff line", () => {
    const line = `    ${E}[0m ${E}[90m 105 |${E}[39m     }) ${E}[33m;${E}[39m`;
    expect(colourPieces(line).map((piece) => piece.text).join("")).toBe("      105 |     }) ;");
    expect(colourPieces(line).find((piece) => piece.text === " 105 |")?.style).toEqual({ fg: 8 });
  });
});
