/**
 * The part of CloudWatch Logs' filter patterns that Autopilot's searches use, for an install whose
 * run logs are not in CloudWatch (docker.ts). Two forms:
 *
 * - Terms: `"a phrase" word ?"either" ?"or" -"not this"`. Every plain term must be in the line,
 *   at least one `?` term when there are any, and no `-` term. Case counts, as in CloudWatch.
 * - JSON: `{ $.kind = "end" || $.seq = 1 }`: the line is one JSON object, and the comparisons,
 *   joined by `||` and `&&` (`&&` binding first), hold. `=` and `!=`, of a string or a number.
 *
 * A pattern of any other shape matches no line: a search never finds more than it asked for.
 */

export type LineMatcher = (line: string) => boolean;

const NONE: LineMatcher = () => false;

export function lineMatcher(pattern: string): LineMatcher {
  const text = pattern.trim();
  if (text === "") return () => true;
  if (text.startsWith("{")) return jsonMatcher(text);
  return termMatcher(text);
}

function termMatcher(text: string): LineMatcher {
  const all: string[] = [];
  const any: string[] = [];
  const not: string[] = [];
  const token = /([?-]?)(?:"((?:[^"\\]|\\.)*)"|(\S+))/g;
  let rest = text;
  for (const match of text.matchAll(token)) {
    const word = match[2] !== undefined ? match[2].replace(/\\(.)/g, "$1") : match[3]!;
    (match[1] === "?" ? any : match[1] === "-" ? not : all).push(word);
    rest = rest.replace(match[0], "");
  }
  if (rest.trim() !== "") return NONE;
  return (line) => all.every((word) => line.includes(word)) && (any.length === 0 || any.some((word) => line.includes(word))) && !not.some((word) => line.includes(word));
}

interface Comparison {
  path: string[];
  op: "=" | "!=";
  value: string | number;
}

function jsonMatcher(text: string): LineMatcher {
  if (!text.endsWith("}")) return NONE;
  const body = text.slice(1, -1).trim();
  // Each `||` holds `&&`s; quoted values never hold either.
  const groups: Comparison[][] = [];
  for (const either of splitOutsideQuotes(body, "||")) {
    const group: Comparison[] = [];
    for (const both of splitOutsideQuotes(either, "&&")) {
      const one = comparison(both.trim());
      if (!one) return NONE;
      group.push(one);
    }
    groups.push(group);
  }
  if (groups.length === 0) return NONE;
  return (line) => {
    const start = line.indexOf("{");
    if (start === -1) return false;
    let value: unknown;
    try {
      value = JSON.parse(line.slice(start));
    } catch {
      return false;
    }
    return groups.some((group) => group.every((one) => holds(value, one)));
  };
}

function comparison(text: string): Comparison | null {
  const match = /^\$\.([A-Za-z_][\w]*(?:\.[A-Za-z_][\w]*)*)\s*(!=|=)\s*(?:"((?:[^"\\]|\\.)*)"|(-?\d+(?:\.\d+)?))$/.exec(text);
  if (!match) return null;
  return {
    path: match[1]!.split("."),
    op: match[2] as "=" | "!=",
    value: match[3] !== undefined ? match[3].replace(/\\(.)/g, "$1") : Number(match[4]),
  };
}

function holds(value: unknown, one: Comparison): boolean {
  let at: unknown = value;
  for (const part of one.path) {
    if (typeof at !== "object" || at === null || Array.isArray(at)) return one.op === "!=";
    at = (at as Record<string, unknown>)[part];
  }
  const same = typeof one.value === "number" ? typeof at === "number" && at === one.value : at === one.value;
  return one.op === "=" ? same : !same;
}

function splitOutsideQuotes(text: string, by: string): string[] {
  const parts: string[] = [];
  let quoted = false;
  let from = 0;
  for (let i = 0; i < text.length; i++) {
    const char = text[i];
    if (char === "\\" && quoted) {
      i++;
      continue;
    }
    if (char === '"') quoted = !quoted;
    else if (!quoted && text.startsWith(by, i)) {
      parts.push(text.slice(from, i));
      from = i + by.length;
      i += by.length - 1;
    }
  }
  parts.push(text.slice(from));
  return parts.map((part) => part.trim()).filter((part) => part !== "");
}
