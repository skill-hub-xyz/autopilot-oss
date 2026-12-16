/**
 * The keys Autopilot uses in its bucket. One rule, kept here so that what builds a key and what
 * writes it agree: the object store refuses any other key (packages/connectors/src/s3.ts), and
 * the stores the tests use refuse them too.
 *
 * A key is in one of the three folders, then letters, digits, dots, underscores, dashes and
 * slashes, at most BUCKET_KEY_LENGTH of them, with no ".." and no empty part.
 */
export const BUCKET_KEY_LENGTH = 200;

const KEY = new RegExp(`^(?:config|drafts|transcripts)/[A-Za-z0-9._/-]{1,${BUCKET_KEY_LENGTH}}$`);

export const isBucketKey = (key: unknown): key is string =>
  typeof key === "string" && KEY.test(key) && !key.includes("..") && !key.includes("//");

const PLAIN = /[A-Za-z0-9-]/;

/**
 * A name that came from outside (a branch, a repository) as one part of a key: letters, digits
 * and dashes as they are, every other byte as "_" and its two hex digits. So "autopilot/eng-9"
 * is "autopilot_2feng-9". No two names make the same part, and no part holds a slash or a dot.
 */
export function bucketKeyPart(name: string): string {
  let part = "";
  for (const byte of new TextEncoder().encode(name)) {
    const char = String.fromCharCode(byte);
    part += PLAIN.test(char) ? char : `_${byte.toString(16).padStart(2, "0")}`;
  }
  return part;
}

/** FNV-1a over a name's bytes, as eight hex digits: enough to tell apart names cut to the same start. */
function shortHash(name: string): string {
  let hash = 0x811c9dc5;
  for (const byte of new TextEncoder().encode(name)) {
    hash ^= byte;
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return hash.toString(16).padStart(8, "0");
}

/**
 * bucketKeyPart, in at most `max` characters and never empty: a name whose part is longer is
 * cut, and ends in "__" and a short hash of the whole name, so that two long names with the
 * same start differ. No name at all is "_", which no name makes.
 */
export function bucketKeyPartWithin(name: string, max: number): string {
  const part = bucketKeyPart(name);
  if (part === "") return "_";
  if (part.length <= max) return part;
  const end = `__${shortHash(name)}`;
  return `${part.slice(0, Math.max(0, max - end.length))}${end}`;
}
