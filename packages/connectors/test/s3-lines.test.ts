import { describe, expect, it } from "vitest";
import { forEachLine } from "../src/s3";

/** A run's stream read line by line, as S3 hands it in chunks. Every line is made up. */

async function* chunks(text: string, size: number): AsyncIterable<Uint8Array> {
  const bytes = new TextEncoder().encode(text);
  for (let i = 0; i < bytes.length; i += size) yield bytes.subarray(i, i + size);
}

async function lines(text: string, size: number, options: { maxBytes: number; lineMax?: number }) {
  const got: string[] = [];
  const said = await forEachLine(chunks(text, size), (line) => got.push(line), options);
  return { got, ...said };
}

describe("a stream read line by line", () => {
  it("hands each line on whole, however the chunks fall, a character split across them included", async () => {
    const text = 'first\n{"é":"ü"}\n\nlast';
    for (const size of [1, 2, 3, 7, 100]) {
      expect(await lines(text, size, { maxBytes: 1000 })).toEqual({ got: ["first", '{"é":"ü"}', "", "last"], bytes: new TextEncoder().encode(text).length, cut: false });
    }
  });

  it("stops at the size cap, and hands on only the whole lines before it", async () => {
    expect(await lines("one\ntwo\nthree\n", 4, { maxBytes: 10 })).toEqual({ got: ["one", "two"], bytes: 10, cut: true });
  });

  it("cuts an over-long line and skips its rest, never holding it", async () => {
    expect(await lines("short\n" + "x".repeat(50) + "\nafter\n", 5, { maxBytes: 1000, lineMax: 10 })).toMatchObject({ got: ["short", "x".repeat(10), "after"], cut: false });
  });
});
