/**
 * Colour in logs. A CI log, or a command's output, colours its words with SGR codes
 * (ESC [ … m). It also moves the cursor, sets window titles, links words and draws progress
 * bars with other control sequences. A page shows only the colour.
 *
 * - `keepColour` keeps SGR codes and drops every other control sequence and control
 *   character. The API sends log text through it, so the text a page gets can do nothing
 *   but colour.
 * - `cleanKeepingColour` checks the plain text for credentials. A token split by colour
 *   codes would slip past a check of the coloured text, so a line in which one is found loses
 *   its colour.
 * - `cutColour` cuts a line to a number of visible characters, never inside a code.
 * - `colourPieces` turns a line into styled pieces for the page.
 *
 * Browser-safe: it imports nothing.
 */

/** A colour: 0 to 255 from the terminal's palette (0 to 15 are the named ones), or "#rrggbb". */
export type LogColour = number | `#${string}`;

export interface ColourStyle {
  fg?: LogColour;
  bg?: LogColour;
  bold?: true;
  dim?: true;
  italic?: true;
  underline?: true;
  inverse?: true;
  strike?: true;
}

export interface ColourPiece {
  text: string;
  /** Null: the terminal's default look. */
  style: ColourStyle | null;
}

const ESC = "\u001b";

/** An SGR code: ESC [ numbers m. A colon separates the parts of a 256-colour or RGB colour. */
const SGR = /\u001b\[([0-9;:]*)m/g;

/**
 * Bidirectional overrides and isolates. A log line holding one can show its words in another
 * order than they are in, so they are dropped like control characters.
 */
const BIDI = /[‪-‮⁦-⁩]/g;

/** Control characters other than tab and ESC, C1 controls, and DEL. */
const CONTROL = /[\u0000-\u0008\u000a-\u001a\u001c-\u001f\u007f-\u009f]/g;

/**
 * What is left of `text` once every control sequence but colour is gone. A carriage return
 * redraws the line on a terminal, as a progress bar does: only what is after the last one
 * that has text after it is kept. Idempotent.
 */
export function keepColour(text: string): string {
  let line = text;
  if (line.includes("\r")) {
    const parts = line.split("\r").filter((part) => part !== "");
    line = parts.length > 0 ? parts[parts.length - 1]! : "";
  }
  let out = "";
  let i = 0;
  while (i < line.length) {
    const at = line.indexOf(ESC, i);
    if (at === -1) {
      out += line.slice(i);
      break;
    }
    out += line.slice(i, at);
    const { end, keep } = escapeAt(line, at);
    if (keep) out += line.slice(at, end);
    i = end;
  }
  return out.replace(CONTROL, "").replace(BIDI, "");
}

/**
 * The escape sequence that starts at `at` (an ESC): where it ends, and whether it is an SGR
 * code that is kept. One that is not finished runs to the end of the line.
 */
function escapeAt(line: string, at: number): { end: number; keep: boolean } {
  const next = line[at + 1];
  if (next === undefined) return { end: at + 1, keep: false };
  if (next === "[") {
    // CSI: parameter bytes, intermediate bytes, one final byte.
    let j = at + 2;
    while (j < line.length && line.charCodeAt(j) >= 0x30 && line.charCodeAt(j) <= 0x3f) j++;
    const params = line.slice(at + 2, j);
    while (j < line.length && line.charCodeAt(j) >= 0x20 && line.charCodeAt(j) <= 0x2f) j++;
    if (j >= line.length) return { end: line.length, keep: false };
    const final = line.charCodeAt(j);
    if (final < 0x40 || final > 0x7e) return { end: j, keep: false };
    const keep = line[j] === "m" && j === at + 2 + params.length && /^[0-9;:]*$/.test(params);
    return { end: j + 1, keep };
  }
  if (next === "]" || next === "P" || next === "X" || next === "^" || next === "_") {
    // OSC, DCS, SOS, PM, APC: a string up to BEL (OSC only) or ESC \. A link's words are
    // outside its two OSC strings, so they stay.
    for (let j = at + 2; j < line.length; j++) {
      if (next === "]" && line[j] === "\u0007") return { end: j + 1, keep: false };
      if (line[j] === ESC && line[j + 1] === "\\") return { end: j + 2, keep: false };
    }
    return { end: line.length, keep: false };
  }
  // Any other: intermediate bytes, then one final byte, such as ESC ( B or ESC 7.
  let j = at + 1;
  while (j < line.length && line.charCodeAt(j) >= 0x20 && line.charCodeAt(j) <= 0x2f) j++;
  if (j < line.length && line.charCodeAt(j) >= 0x30 && line.charCodeAt(j) <= 0x7e) return { end: j + 1, keep: false };
  return { end: j, keep: false };
}

/** The text alone: no colour codes, and none of what `keepColour` drops. */
export function plainText(text: string): string {
  return keepColour(text).replace(SGR, "");
}

/**
 * `clean` (which removes credentials from plain text) applied to a coloured line. When it
 * changes nothing, the line keeps its colour; when it finds something, the cleaned plain
 * text is what is kept.
 */
export function cleanKeepingColour(text: string, clean: (plain: string) => string): string {
  const coloured = keepColour(text);
  const plain = coloured.replace(SGR, "");
  const cleaned = clean(plain);
  return cleaned === plain ? coloured : cleaned;
}

/**
 * The line cut to at most `max` visible characters, with "…" as the last of them when it is
 * cut. Colour codes do not count, and no code is cut in two.
 */
export function cutColour(text: string, max: number): string {
  const line = keepColour(text);
  if (line.replace(SGR, "").length <= max) return line;
  if (max <= 0) return "";
  let out = "";
  let seen = 0;
  let i = 0;
  while (i < line.length && seen < max - 1) {
    if (line[i] === ESC) {
      const end = line.indexOf("m", i);
      out += line.slice(i, end + 1);
      i = end + 1;
      continue;
    }
    // A pair of surrogates is one character: it is never cut in two either.
    const code = line.charCodeAt(i);
    const width = code >= 0xd800 && code <= 0xdbff && i + 1 < line.length ? 2 : 1;
    out += line.slice(i, i + width);
    i += width;
    seen++;
  }
  return `${out}…`;
}

/** The pieces of one line and how each looks. Neighbours that look the same are one piece. */
export function colourPieces(text: string): ColourPiece[] {
  const line = keepColour(text);
  const pieces: ColourPiece[] = [];
  let style: ColourStyle = {};
  let last = 0;
  const push = (words: string) => {
    if (words === "") return;
    const look = Object.keys(style).length > 0 ? { ...style } : null;
    const before = pieces[pieces.length - 1];
    if (before && sameStyle(before.style, look)) before.text += words;
    else pieces.push({ text: words, style: look });
  };
  for (const match of line.matchAll(SGR)) {
    push(line.slice(last, match.index));
    style = applySgr(style, match[1] ?? "");
    last = (match.index ?? 0) + match[0].length;
  }
  push(line.slice(last));
  return pieces;
}

function sameStyle(a: ColourStyle | null, b: ColourStyle | null): boolean {
  if (a === null || b === null) return a === b;
  const keys = new Set([...Object.keys(a), ...Object.keys(b)]) as Set<keyof ColourStyle>;
  for (const key of keys) if (a[key] !== b[key]) return false;
  return true;
}

/** The style after one SGR code's numbers. Numbers it does not know are passed over. */
function applySgr(current: ColourStyle, params: string): ColourStyle {
  const style: ColourStyle = { ...current };
  const groups = params === "" ? ["0"] : params.split(";");
  for (let i = 0; i < groups.length; i++) {
    const parts = groups[i]!.split(":");
    const code = parts[0] === "" ? 0 : Number(parts[0]);
    if (!Number.isInteger(code)) continue;
    if (code === 38 || code === 48) {
      let colour: LogColour | null;
      if (parts.length > 1) {
        colour = extendedColour(parts.slice(1));
      } else {
        const mode = Number(groups[i + 1]);
        const take = mode === 5 ? 2 : mode === 2 ? 4 : 0;
        colour = take > 0 ? extendedColour(groups.slice(i + 1, i + 1 + take)) : null;
        i += take;
      }
      if (colour !== null) style[code === 38 ? "fg" : "bg"] = colour;
      continue;
    }
    applyOne(style, code, parts);
  }
  return style;
}

/** The colour of a 38 or 48 code: [5, n] or [2, r, g, b]; with colons, [2, "", r, g, b] too. */
function extendedColour(parts: readonly string[]): LogColour | null {
  const mode = Number(parts[0]);
  if (mode === 5) {
    const n = Number(parts[1]);
    return parts[1] !== "" && Number.isInteger(n) && n >= 0 && n <= 255 ? n : null;
  }
  if (mode === 2) {
    const rgb = parts.slice(-3);
    if (parts.length < 4 || rgb.some((part) => part === "")) return null;
    const values = rgb.map(Number);
    if (values.some((value) => !Number.isInteger(value) || value < 0 || value > 255)) return null;
    return `#${values.map((value) => value.toString(16).padStart(2, "0")).join("")}`;
  }
  return null;
}

function applyOne(style: ColourStyle, code: number, parts: readonly string[]): void {
  if (code === 0) {
    for (const key of Object.keys(style) as (keyof ColourStyle)[]) delete style[key];
  } else if (code === 1) style.bold = true;
  else if (code === 2) style.dim = true;
  else if (code === 3) style.italic = true;
  else if (code === 4) {
    // 4:0 is "no underline"; every other kind of underline shows as one.
    if (parts[1] === "0") delete style.underline;
    else style.underline = true;
  } else if (code === 7) style.inverse = true;
  else if (code === 9) style.strike = true;
  else if (code === 22) {
    delete style.bold;
    delete style.dim;
  } else if (code === 23) delete style.italic;
  else if (code === 24) delete style.underline;
  else if (code === 27) delete style.inverse;
  else if (code === 29) delete style.strike;
  else if (code >= 30 && code <= 37) style.fg = code - 30;
  else if (code === 39) delete style.fg;
  else if (code >= 40 && code <= 47) style.bg = code - 40;
  else if (code === 49) delete style.bg;
  else if (code >= 90 && code <= 97) style.fg = code - 90 + 8;
  else if (code >= 100 && code <= 107) style.bg = code - 100 + 8;
}
