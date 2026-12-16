import { REDACTED, head, redact } from "../redact";

/**
 * Text that comes from outside: a scanner's output, an advisory's words, a file's lines. It is
 * data to show a person, never anything to act on, and it is kept only cleaned: no control or
 * invisible characters (those can show words in another order than they are in), nothing
 * shaped like a credential, and cut to a limit.
 *
 * Browser-safe.
 */

/** Control characters but for line breaks and tabs, invisible format characters, and Unicode's own line breaks. */
const UNSEEN = /[^\P{Cc}\n\t]|[\p{Cf}\p{Zl}\p{Zp}]/gu;

/** How much of a text is read to keep `maxChars` of it: a megabyte is not cleaned to keep a paragraph. */
const readChars = (maxChars: number): number => maxChars * 4 + 2_000;

/** Several lines of text, cleaned and cut. Empty for anything that is not text. */
export function cleanText(raw: unknown, maxChars: number): string {
  if (typeof raw !== "string") return "";
  // Cut generously first.
  const piece = raw.length > readChars(maxChars) ? raw.slice(0, readChars(maxChars)) : raw;
  return head(redact(piece.replace(/\r\n?/g, "\n").replace(UNSEEN, "")).trim(), maxChars);
}

/** One line of text, cleaned and cut: every run of white space becomes one space. */
export function cleanLine(raw: unknown, maxChars: number): string {
  return head(cleanText(raw, maxChars * 2).replace(/\s+/g, " ").trim(), maxChars);
}

/** A name with no white space in it: a package, a version, a rule's id. Null when it is not one. */
export function cleanName(raw: unknown, maxChars: number): string | null {
  if (typeof raw !== "string") return null;
  const text = raw.trim();
  if (text === "" || text.length > maxChars || /[\s\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(text)) return null;
  return text;
}

/** An https address, as written. Null for anything else: no other scheme is ever shown as a link. */
export function httpsUrl(raw: unknown, maxChars = 300): string | null {
  if (typeof raw !== "string") return null;
  const text = raw.trim();
  if (text.length > maxChars || !/^https:\/\/[^\s\p{Cc}\p{Cf}<>"'`\\]+$/u.test(text)) return null;
  try {
    const url = new URL(text);
    return url.protocol === "https:" && url.username === "" && url.password === "" ? text : null;
  } catch {
    return null;
  }
}

/** A time as ISO 8601, from anything Date reads. Null when it reads as no time. */
export function isoTime(raw: unknown): string | null {
  if (typeof raw !== "string" || raw.length > 40) return null;
  const at = Date.parse(raw);
  return Number.isFinite(at) ? new Date(at).toISOString() : null;
}

/** A day as YYYY-MM-DD that is a real day. Null otherwise. */
export function isoDay(raw: unknown): string | null {
  if (typeof raw !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(raw)) return null;
  const at = Date.parse(`${raw}T00:00:00Z`);
  return Number.isFinite(at) && new Date(at).toISOString().slice(0, 10) === raw ? raw : null;
}

/**
 * One line of a file, as evidence: its indentation kept, no control or invisible characters,
 * nothing shaped like a credential, no quoted value given to a name that reads like a secret
 * (secretNamesOut), no string on a line that names a secret, and cut. Cleaning a cleaned line
 * changes nothing. Empty for anything that is not text.
 *
 * "Names a secret" is read twice. With the line's strings left aside: a name there
 * (`setPassword("…")`, `const db_password: string = "…"`) and no string at all is kept. Then
 * the whole line, what is inside its quotes too, because a string often carries both the name
 * and the value (`"Server=db;Password=…"`), and a quote character is not always a string's:
 * the apostrophe of `// the user's password is "…"`, an inch mark, a Rust lifetime. Read only
 * with its strings left aside, such a quote hid the name that follows it and the value was
 * kept. On a line that names a secret only this second way, the one string kept is the quoted
 * name of a value already taken out (`"client_secret": "[redacted]"`): the name is what the
 * evidence is for. The price: `log("token refreshed")` loses its string. Evidence may say
 * less, never a secret.
 *
 * A line longer than what is read of it (readChars: a minified file's one line) keeps nothing:
 * LINE_TOO_LONG stands in its place, whole whatever maxChars is, so that cleaning it again gives
 * it back. Its first characters are no evidence to keep: a secret's name may stand past the cut,
 * where nothing looked for it, and an unquoted value (`VALUE=…; … PASSWORD=$VALUE`) has no
 * string to take out.
 */
export function cleanCodeLine(raw: unknown, maxChars: number): string {
  if (typeof raw !== "string") return "";
  if (raw === LINE_TOO_LONG || raw.length > readChars(maxChars)) return LINE_TOO_LONG;
  const line = cleanedWhole(raw, maxChars);
  const kept = namesSecret(withoutStrings(line)) ? withoutStrings(line, true) : namesSecret(line) ? withoutStrings(line, true, true) : line;
  return kept.slice(0, maxChars);
}

/** What a finding's evidence shows of a line too long to be read whole (cleanCodeLine). */
export const LINE_TOO_LONG = "This line is too long to show.";

/**
 * A command a fix hands on to be run or written, cleaned as a line of code but for namesSecret:
 * it is the change to make, so its strings are kept (`FROM --platform="linux/amd64" … AS auth`).
 */
export function cleanCommand(raw: unknown, maxChars: number): string {
  return cleanedWhole(raw, maxChars).slice(0, maxChars);
}

/** A line with no control or invisible characters, nothing shaped like a credential, and secretNamesOut: not yet cut. */
function cleanedWhole(raw: unknown, maxChars: number): string {
  if (typeof raw !== "string") return "";
  const piece = raw.length > readChars(maxChars) ? raw.slice(0, readChars(maxChars)) : raw;
  return secretNamesOut(redact(piece.replace(/[\r\n]+/g, " ").replace(UNSEEN, "")));
}

/**
 * Whether a piece of a line has a name that reads like a secret's (isSecretName):
 * `const db_password: string = "…"`, `setPassword("…")`, `new Credentials("…", "…")`,
 * `#define DB_PASSWORD "…"`. A secret's value given through a type, a call or a macro is not
 * right after its name, as secretNamesOut wants it. A comment counts (old secrets sit in
 * commented-out code). The bare modifier `private` does not, which would empty most class
 * members' strings: `privateKey` and `PRIVATE_PEM` still count. cleanCodeLine says what is read.
 */
function namesSecret(text: string): boolean {
  return (text.match(/[A-Za-z_$][\w$]*/g) ?? []).some((name) => name.toLowerCase() !== "private" && isSecretName(name));
}

/**
 * The words of a name that say what it holds is secret, as code spells them: `encryptionKey`,
 * `DB_PASSWORD`, `api-key`, `"client_secret"`. A name is split into its words (snake, kebab,
 * dotted and camel case) and one of them must be one of these, so `monkey`, `author` and
 * `keyboard` are not secret names. Wider than what logs take out (redact), for evidence only.
 */
const SECRET_WORDS = new Set([
  "key", "keys", "apikey", "accesskey", "authkey", "secretkey", "privatekey", "signingkey", "encryptionkey", "masterkey", "privkey",
  "secret", "secrets", "token", "tokens", "authtoken", "accesstoken", "refreshtoken",
  "password", "passwords", "passwd", "pwd", "pass", "passphrase", "passcode", "pin",
  "credential", "credentials", "creds", "cred", "auth", "authorization",
  "salt", "seed", "signature", "sig", "private", "cipher", "hmac", "otp", "totp",
]);

/** Whether a name in code reads like a secret's (SECRET_WORDS). */
export function isSecretName(name: string): boolean {
  const words = name
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .replace(/([A-Z]+)([A-Z][a-z])/g, "$1 $2")
    .toLowerCase()
    .split(/[^a-z0-9]+/);
  return words.some((word) => SECRET_WORDS.has(word));
}

/**
 * A name, then what gives it a value (or compares it with one: a hard-coded password is often
 * checked, not assigned), then a quoted value: `key = "…"`, `"key": "…"`, `key := "…"`,
 * `key => "…"`, `headers["Key"] = "…"`, `key === "…"`. A value whose closing quote is cut off
 * runs to the end of the line.
 */
const NAMED_VALUE = /(["'`]?)([A-Za-z_$][\w$.-]{0,100})\1(\]?)(\s{0,8}(?:===?|!==?|:=|=>|[:=])\s{0,8})(["'`])((?:\\.|(?!\5)[^\\])*)(\5|$)/g;

/**
 * A line with every quoted value given to a name that reads like a secret taken out, whatever
 * the value's shape: `const encryptionKey = "correcthorsebatterystaple"` keeps its name and
 * loses its value. Code that is not a quoted value stays: `token = getToken()`.
 */
export function secretNamesOut(line: string): string {
  return line.replace(NAMED_VALUE, (match, quote: string, name: string, bracket: string, gives: string, open: string, value: string, close: string) =>
    value === "" || value === REDACTED || !isSecretName(name) ? match : `${quote}${name}${quote}${bracket}${gives}${open}${REDACTED}${close}`,
  );
}

/** A name as a string holds it: `"client_secret"`, `"Authorization"`. */
const QUOTED_NAME = /^[A-Za-z_$][\w$.-]{0,100}$/;
/** Right after a quoted name: what gives it a value, then a value already taken out. */
const GIVEN_REDACTED = new RegExp(`^\\]?\\s{0,8}(?:===?|!==?|:=|=>|[:=])\\s{0,8}(["'\`])${REDACTED.replace(/[[\]]/g, "\\$&")}\\1`);

/**
 * A line with the content of every string literal taken out: `open("admin", 'x')` reads
 * `open("", '')`. A string whose closing quote is missing runs to the end of the line. With
 * keepRedacted, a value already taken out still says so: `"[redacted]"`. With keepNames, the
 * quoted name of such a value stays as well: `"client_secret": "[redacted]"`.
 */
export function withoutStrings(line: string, keepRedacted = false, keepNames = false): string {
  return line.replace(/(["'`])((?:\\.|(?!\1)[^\\])*)(\1|$)/g, (match, open: string, value: string, close: string, at: number) => {
    if (keepRedacted && value === REDACTED) return `${open}${value}${close}`;
    const named = keepNames && close !== "" && QUOTED_NAME.test(value) && isSecretName(value) && GIVEN_REDACTED.test(line.slice(at + match.length));
    return named ? match : `${open}${close}`;
  });
}
