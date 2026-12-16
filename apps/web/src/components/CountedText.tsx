import { useId, useRef, useState, type DragEvent, type InputHTMLAttributes, type Ref, type TextareaHTMLAttributes } from "react";
import { Button } from "./Button";
import "./counted-text.css";

/**
 * A box for a person's words that never drops what they paste. A browser's maxLength cuts a
 * paste at the limit without a word, and the rest is lost unseen; this box keeps all of it.
 * Near its limit it counts ("9,200 of 10,000"); past it, a plain line says how much to take out,
 * and the form it is in refuses to send (tooLong) until it fits, with the text still there.
 *
 * With `files`, a text file dropped on the box, or chosen with "From a file", puts its text in
 * the box, read in the browser: nothing is uploaded but the words, sent as any typed ones are.
 * A file that is not text, or larger than the limit, is refused with a line that says why.
 */

/** From this share of the limit on, the box shows its count. */
const COUNT_FROM = 0.8;
const plain = (n: number) => n.toLocaleString("en-US");

/** Whether a text is past its limit: the form refuses to send it. */
export const tooLong = (text: string, max: number): boolean => text.length > max;

/** What the box says under it, or null while there is room enough not to count. */
export function countWords(text: string, max: number): { words: string; over: boolean } | null {
  const length = text.length;
  if (length > max) {
    const extra = length - max;
    return { words: `${plain(length)} of ${plain(max)} characters: take out ${plain(extra)} ${extra === 1 ? "character" : "characters"} to send.`, over: true };
  }
  return length >= max * COUNT_FROM ? { words: `${plain(length)} of ${plain(max)}`, over: false } : null;
}

/** File names a person's text comes in: notes, data and source files. */
const TEXT_NAME =
  /\.(?:md|markdown|mdx|txt|text|rst|adoc|log|json|jsonc|json5|ndjson|csv|tsv|ya?ml|toml|ini|cfg|conf|env|properties|xml|html?|svg|css|scss|sass|less|js|jsx|mjs|cjs|ts|tsx|mts|cts|vue|svelte|py|rb|go|rs|java|kt|kts|scala|swift|m|mm|c|h|cc|cpp|hpp|cs|php|sh|bash|zsh|fish|ps1|sql|graphql|gql|proto|prisma|tf|hcl|gradle|dart|ex|exs|erl|lua|r|pl|diff|patch|dockerfile|gitignore|editorconfig)$/i;
const TEXT_TYPE = /^(?:text\/|application\/(?:json|ld\+json|x-ndjson|xml|x-yaml|yaml|toml|javascript|typescript|x-sh|sql|graphql))/i;

/** Whether a file reads as text, by its type or its name. */
export function isTextFile(file: { name: string; type: string }): boolean {
  return TEXT_TYPE.test(file.type) || TEXT_NAME.test(file.name) || /^(?:Dockerfile|Makefile|README|LICENSE)$/i.test(file.name);
}

/**
 * A file's text for the box, or why it is refused. `room` is the limit: a file past it is refused
 * whole, never cut.
 */
export async function readTextFile(file: File, room: number): Promise<{ text: string } | { why: string }> {
  if (!isTextFile(file)) return { why: `${file.name} is not a text file. Choose a text file, such as .md, .txt, .json, .csv or a source file.` };
  // Four bytes a character at most: a file larger than that cannot fit, and is not read.
  if (file.size > room * 4) return { why: `${file.name} is too large: an answer here takes at most ${plain(room)} characters.` };
  let text: string;
  try {
    text = await file.text();
  } catch {
    return { why: `${file.name} could not be read.` };
  }
  if (text.includes("\u0000")) return { why: `${file.name} does not read as text.` };
  text = text.replace(/^﻿/, "").replace(/\r\n?/g, "\n");
  if (text.length > room) {
    return { why: `${file.name} has ${plain(text.length)} characters: an answer here takes at most ${plain(room)}. Take some out first.` };
  }
  return { text };
}

type Shared = {
  value: string;
  max: number;
  onText: (text: string) => void;
  /** Offers "From a file", and takes a text file dropped on the box. */
  files?: boolean;
};

type AreaProps = Shared & { line?: false; ref?: Ref<HTMLTextAreaElement> } & Omit<
    TextareaHTMLAttributes<HTMLTextAreaElement>,
    "value" | "onChange" | "maxLength" | "ref"
  >;
type LineProps = Shared & { line: true; ref?: Ref<HTMLInputElement> } & Omit<
    InputHTMLAttributes<HTMLInputElement>,
    "value" | "onChange" | "maxLength" | "ref"
  >;

export function CountedText(props: AreaProps | LineProps) {
  const countId = useId();
  const picker = useRef<HTMLInputElement>(null);
  const [problem, setProblem] = useState<string | null>(null);
  const { value, max, onText, files = false, line: _line, ...rest } = props;
  const count = countWords(value, max);
  const described = [rest["aria-describedby"], count ? countId : null].filter(Boolean).join(" ") || undefined;
  const disabled = rest.disabled === true || ("readOnly" in rest && rest.readOnly === true);

  const take = async (file: File | undefined) => {
    if (!file || disabled) return;
    const read = await readTextFile(file, max);
    if ("why" in read) {
      setProblem(read.why);
      return;
    }
    setProblem(null);
    onText(value.trim() === "" ? read.text : `${value.replace(/\s+$/, "")}\n\n${read.text}`);
  };
  const dropping = files
    ? {
        onDragOver: (event: DragEvent) => {
          if (event.dataTransfer.types.includes("Files")) event.preventDefault();
        },
        onDrop: (event: DragEvent) => {
          if (event.dataTransfer.files.length === 0) return;
          event.preventDefault();
          void take(event.dataTransfer.files[0]);
        },
      }
    : {};

  const box = props.line ? (
    <input
      {...(rest as Omit<LineProps, keyof Shared | "line">)}
      {...dropping}
      ref={props.ref}
      value={value}
      aria-describedby={described}
      aria-invalid={count?.over ? true : rest["aria-invalid"]}
      onChange={(event) => {
        setProblem(null);
        onText(event.target.value);
      }}
    />
  ) : (
    <textarea
      {...(rest as Omit<AreaProps, keyof Shared | "line">)}
      {...dropping}
      ref={props.ref}
      value={value}
      aria-describedby={described}
      aria-invalid={count?.over ? true : rest["aria-invalid"]}
      onChange={(event) => {
        setProblem(null);
        onText(event.target.value);
      }}
    />
  );

  return (
    <div className="counted">
      {box}
      {(count !== null || files) && (
        <div className="counted__foot">
          {files && (
            <>
              <Button variant="ghost" size="compact" disabled={disabled} onClick={() => picker.current?.click()}>
                From a file
              </Button>
              <input
                ref={picker}
                type="file"
                hidden
                tabIndex={-1}
                aria-hidden="true"
                onChange={(event) => {
                  void take(event.target.files?.[0]);
                  event.target.value = "";
                }}
              />
            </>
          )}
          {count !== null && (
            <span id={countId} className="counted__count" data-over={count.over ? "" : undefined} role={count.over ? "alert" : undefined}>
              {count.words}
            </span>
          )}
        </div>
      )}
      {problem !== null && (
        <p className="counted__problem" role="alert">
          {problem}
        </p>
      )}
    </div>
  );
}
