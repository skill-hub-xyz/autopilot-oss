/**
 * Nothing Autopilot posts to Linear or GitHub, logs or keeps may carry a credential. Output
 * from the worker passes through here first: known secrets, in the forms a command may print
 * them in, then common credential shapes.
 *
 * No shape runs past a quote or splits a backslash escape, so a line of JSON is still JSON
 * once it is cleaned whole: a run's transcript is cleaned line by line.
 */
const TOKEN_SHAPES: readonly RegExp[] = [
  /gh[pousr]_[A-Za-z0-9_]{20,}/g, // GitHub tokens
  /github_pat_[A-Za-z0-9_]{20,}/g,
  /sk-ant-[A-Za-z0-9_-]{20,}/g, // Anthropic
  /sk-[A-Za-z0-9_-]{20,}/g, // OpenAI style
  /lin_(?:api|oauth)_[A-Za-z0-9]{20,}/g, // Linear
  // JWT. It may only begin where a word begins: tried at every "eyJ" inside one long word,
  // this pattern takes time that grows with the square of the text.
  /(?<![A-Za-z0-9_-])eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}/g,
  /(authorization:\s*(?:basic|bearer)\s+)[A-Za-z0-9+/=._-]{12,}/gi,
  /(?<![A-Za-z0-9])(?:AKIA|ASIA)[A-Z0-9]{16}(?![A-Za-z0-9])/g, // AWS access key ids
  // A private key, to its end line, or else to the end of the text (or of the JSON string).
  /-----BEGIN [A-Z0-9 ]{0,40}PRIVATE KEY-----(?:(?:[^"\\]|\\[^"])*?-----END [A-Z0-9 ]{0,40}PRIVATE KEY-----|(?:[^"\\]|\\[^"])*)/g,
  // The password in an address: scheme://user:password@host.
  /(\b[A-Za-z][A-Za-z0-9+.-]{1,20}:\/\/[^\s:/@"'\\]{1,100}:)[^\s@/"'\\]{1,200}(?=@)/g,
];

/**
 * A value given to a name that says it is secret: `DB_PASSWORD=…`, `"api_key": "…"`. Only a
 * value with a letter and a digit is taken, so code such as `token = getToken()` stays.
 * The value is matched first and judged after: a pattern that looked ahead for the digit
 * would scan to the end of the text at every name, which takes time that grows with its square.
 */
const SECRET_VALUE =
  /((?:passw(?:or)?d|secret|token|api[_-]?key|access[_-]?key|private[_-]?key|client[_-]?secret|credentials?)[A-Za-z0-9_-]{0,20}(?:\\?["'])?\s{0,8}[:=]\s{0,8}(?:\\?["'])?)([^\s"'`\\,;&()[\]{}<>]{8,512})/gi;
const looksSecret = (value: string) => /\d/.test(value) && /[A-Za-z]/.test(value);

export const REDACTED = "[redacted]";

export function redact(text: string, secrets: readonly (string | undefined)[] = []): string {
  let out = text;
  for (const secret of secrets) {
    if (!secret || secret.length < 8) continue;
    for (const form of formsOf(secret)) out = out.split(form).join(REDACTED);
  }
  for (const shape of TOKEN_SHAPES) {
    out = out.replace(shape, (match, keep?: unknown) =>
      typeof keep === "string" ? `${keep}${REDACTED}` : REDACTED,
    );
  }
  return out.replace(SECRET_VALUE, (match, name: string, value: string) =>
    looksSecret(value) ? `${name}${REDACTED}` : match,
  );
}

const BASE64 = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";

/** Base64 of whole groups of three bytes, so with no padding. */
function base64(bytes: Uint8Array): string {
  let out = "";
  for (let i = 0; i + 2 < bytes.length; i += 3) {
    const n = (bytes[i]! << 16) | (bytes[i + 1]! << 8) | bytes[i + 2]!;
    out += BASE64[(n >> 18) & 63]! + BASE64[(n >> 12) & 63]! + BASE64[(n >> 6) & 63]! + BASE64[n & 63]!;
  }
  return out;
}

function urlForm(secret: string): string {
  try {
    return encodeURIComponent(secret);
  } catch {
    return secret; // a lone surrogate, which no address can carry
  }
}

const forms = new Map<string, readonly string[]>();

/**
 * A known secret, and the forms a command may print it in: as JSON writes it, URL-encoded,
 * in hex, and in base64. In base64 of a longer text, the secret's bytes fall in one of three
 * places against the groups of three, and from each place its whole groups encode the same
 * way wherever the text puts them. So the three cores are looked for, and at most two bytes
 * at either end of the secret stay unrecognised.
 */
function formsOf(secret: string): readonly string[] {
  const known = forms.get(secret);
  if (known) return known;
  const bytes = new TextEncoder().encode(secret);
  const hex = Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");
  const found = new Set([secret, JSON.stringify(secret).slice(1, -1), urlForm(secret), hex, hex.toUpperCase()]);
  for (let skip = 0; skip < 3; skip++) {
    const whole = Math.floor((bytes.length - skip) / 3) * 3;
    if (whole < 12) continue;
    const core = base64(bytes.subarray(skip, skip + whole));
    found.add(core).add(core.replace(/\+/g, "-").replace(/\//g, "_"));
  }
  // The longest first: a shorter form could lie inside a longer one.
  const list = [...found].filter((form) => form.length >= 8).sort((a, b) => b.length - a.length);
  if (forms.size >= 64) forms.clear();
  forms.set(secret, list);
  return list;
}

/** Keeps the end of a text, which is where a failure shows. */
export function tail(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text;
  return `…${text.slice(text.length - (maxChars - 1))}`;
}

const KEY_BEGIN = /-----BEGIN [A-Z0-9 ]{0,40}PRIVATE KEY-----/;
const KEY_END = /-----END [A-Z0-9 ]{0,40}PRIVATE KEY-----/;
/**
 * A line of a private key's body: base64 alone, as PEM wraps it at 64 and OpenSSH at 70. A
 * GitHub Actions log puts the time before each line.
 */
const KEY_LINE = /^\s*(?:\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z\s?)?([A-Za-z0-9+/]{1,76}={0,2})\s*$/;
/** The same as a text's first line, which the cut may have left with only the end of its time. */
const KEY_LINE_FIRST = /^\s*(?:[0-9:.TZ-]{1,33}\s)?([A-Za-z0-9+/]{1,76}={0,2})\s*$/;
/**
 * An encrypted PEM key's header lines, which come before its body with a blank line after
 * them: "Proc-Type: 4,ENCRYPTED" and "DEK-Info: AES-128-CBC,<hex>".
 */
const KEY_HEADER = /^\s*(?:\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z\s?)?(?:Proc-Type|DEK-Info): ?[A-Za-z0-9,-]{1,120}\s*$/;
/** A line with nothing on it, or in a GitHub Actions log nothing but the time. */
const BLANK_LINE = /^\s*(?:\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z)?\s*$/;
/** What the cut may leave of such a line: the end of its time, which ends in Z. */
const BLANK_LINE_END = /^\s*[0-9:.T-]{0,32}Z\s*$/;
/** What a cut may leave of a header line, or of the time before it: its end. */
const KEY_HEADER_END = /^[A-Za-z0-9,.: -]{1,160}\s*$/;
/** A key's line shorter than this is its last one, or one the cut shortened. */
const KEY_LINE_FULL = 40;
/** Only lines up to this long are looked at: no line of a key is longer. */
const KEY_LINE_MAX = 200;

/**
 * Where the lines read so far leave off in a key's start: before any of them; in what the cut
 * left of a line of its body or of a header line, or of a header line alone; in its header
 * lines; in the blank line after them; or in its body.
 */
type KeyPlace = "start" | "part" | "header part" | "header" | "blank" | "body";

/**
 * Where a line leaves off, read on from where the lines before it did. "last" for a short
 * line of a key's body, which is its last. Null when the line is no part of a key.
 */
function keyPlaceAfter(place: KeyPlace, line: string): KeyPlace | "last" | null {
  const body = (place === "start" ? KEY_LINE_FIRST : KEY_LINE).exec(line)?.[1];
  const full = body !== undefined && body.length >= KEY_LINE_FULL;
  switch (place) {
    case "start":
      if (full) return "body";
      if (body !== undefined) return "part";
      // An empty first line: the cut fell at a line's end, and the next is as good as first.
      if (line.trim() === "") return "start";
      if (BLANK_LINE.test(line) || BLANK_LINE_END.test(line)) return "blank";
      if (KEY_HEADER.test(line)) return "header";
      return KEY_HEADER_END.test(line) ? "header part" : null;
    case "part":
      if (full) return "body";
      if (KEY_HEADER.test(line)) return "header";
      return BLANK_LINE.test(line) ? "blank" : null;
    case "header part":
    case "header":
      if (KEY_HEADER.test(line)) return "header";
      return BLANK_LINE.test(line) ? "blank" : null;
    case "blank":
      return full ? "body" : null;
    case "body":
      if (full) return "body";
      return body !== undefined ? "last" : null;
  }
}

/**
 * The start of a text whose start was cut off, without what may be the rest of a private key:
 * the masking knows a key by its first line, and the cut may have taken it. Either all of it
 * up to a key's end line with no begin line before it, or else, whether or not an end line
 * follows, the lines of a key's body that the text begins with. Those are lines of base64
 * alone and of full length, but for the first, which the cut may have shortened, and the last.
 * Before them may come what is left of an encrypted key's header lines, and then the blank
 * line that ends those.
 */
export function withoutCutKey(text: string): string {
  const end = KEY_END.exec(text);
  if (end && !KEY_BEGIN.test(text.slice(0, end.index))) return text.slice(end.index + end[0].length);
  let place: KeyPlace = "start";
  let at = 0;
  let cut = 0;
  while (at < text.length) {
    const next = text.indexOf("\n", at);
    const stop = next === -1 ? text.length : next;
    const then: KeyPlace | "last" | null = stop - at > KEY_LINE_MAX ? null : keyPlaceAfter(place, text.slice(at, stop));
    if (then === null) break;
    at = next === -1 ? text.length : next + 1;
    cut = at;
    if (then === "last") break;
    place = then;
  }
  return place === "body" ? text.slice(cut) : text;
}

/**
 * The end of a text of any size, with credentials removed, in bounded time.
 *
 * Cleaning first would mean scanning megabytes that are then thrown away. Cutting first
 * could cut a credential in two and leave a part of it unrecognised. So a generous piece of
 * the end is taken, the start of the piece is dropped as far as a cut credential can reach,
 * the rest is cleaned, and only then is it cut to size.
 */
export function cleanTail(
  text: string,
  maxChars: number,
  secrets: readonly (string | undefined)[] = [],
): string {
  const window = Math.max(maxChars * 4, 20_000);
  if (text.length <= window) return tail(redact(text, secrets), maxChars);
  const piece = text.slice(text.length - window);
  // The longest shapes above but one are three words: "authorization: bearer <token>",
  // "DB_PASSWORD = <value>". The cut may have fallen anywhere in one, so the first three
  // words of the piece go. A piece with fewer words than that is one blob, and nothing of
  // it is kept.
  const start = /^\S*(?:\s+\S+){2}\s+/.exec(piece);
  // The other is a private key, many lines long. The cut may have left the rest of it without
  // the line that begins it, with or without its end line, and so that goes too.
  const whole = withoutCutKey(start ? piece.slice(start[0].length) : "");
  return tail(`…${redact(whole, secrets)}`, maxChars);
}

/** The start of a text. The cut falls on white space, so no credential is left half shown. */
export function head(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text;
  const piece = text.slice(0, maxChars);
  const gap = Math.max(piece.lastIndexOf(" "), piece.lastIndexOf("\n"), piece.lastIndexOf("\t"));
  return `${gap === -1 ? "" : piece.slice(0, gap)}…`;
}

/** The shortest piece of a secret that is taken out on its own: a longer run of it is a leak. */
export const SECRET_PIECE = 8;

/**
 * Takes out any run of at least eight characters that is also a run of a known secret: a
 * provider's error may echo a part of the key it refused ("…key ending 9fQ2xY7kLm"), which
 * redact, matching the whole secret or its shape, lets through. Each such run is replaced
 * whole. For short texts the worker writes or reports, such as a failed check's reason: its
 * cost grows with the text's length times the number of secrets.
 */
export function redactPieces(text: string, secrets: readonly (string | undefined)[] = []): string {
  const covered = new Uint8Array(text.length);
  let any = false;
  for (const secret of secrets) {
    if (!secret || secret.length < SECRET_PIECE) continue;
    const pieces = new Set<string>();
    for (let i = 0; i + SECRET_PIECE <= secret.length; i++) pieces.add(secret.slice(i, i + SECRET_PIECE));
    for (let i = 0; i + SECRET_PIECE <= text.length; i++) {
      if (!pieces.has(text.slice(i, i + SECRET_PIECE))) continue;
      covered.fill(1, i, i + SECRET_PIECE);
      any = true;
    }
  }
  if (!any) return text;
  let out = "";
  for (let i = 0; i < text.length; i++) {
    if (!covered[i]) out += text[i];
    else if (i === 0 || !covered[i - 1]) out += REDACTED;
  }
  return out;
}
