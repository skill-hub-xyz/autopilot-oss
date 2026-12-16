import type { Cvss } from "@autopilot/core/security";

/**
 * A CVSS score from its vector, where a source gives the vector alone, as OSV does. Versions
 * 3.0 and 3.1 are scored by the formula in FIRST's specification; version 2.0 too. Any other
 * (4.0) is not scored here: its score comes from NVD's records, or the finding goes by the
 * source's own word for its severity.
 */

const V3_WEIGHTS: Readonly<Record<string, Readonly<Record<string, number>>>> = {
  AV: { N: 0.85, A: 0.62, L: 0.55, P: 0.2 },
  AC: { L: 0.77, H: 0.44 },
  UI: { N: 0.85, R: 0.62 },
  C: { H: 0.56, L: 0.22, N: 0 },
  I: { H: 0.56, L: 0.22, N: 0 },
  A: { H: 0.56, L: 0.22, N: 0 },
};

/** CVSS 3.x's rounding up to one decimal, as the specification writes it. */
function roundUp(value: number): number {
  const whole = Math.round(value * 100_000);
  return whole % 10_000 === 0 ? whole / 100_000 : (Math.floor(whole / 10_000) + 1) / 10;
}

function parts(vector: string): Map<string, string> {
  const map = new Map<string, string>();
  for (const part of vector.split("/")) {
    const [key, value] = part.split(":");
    if (key && value) map.set(key, value);
  }
  return map;
}

/** The base score of a CVSS 3.0 or 3.1 vector. Null when it is not one. */
export function scoreV3(vector: string): number | null {
  if (!/^CVSS:3\.[01]\//.test(vector)) return null;
  const m = parts(vector);
  const weight = (key: string) => V3_WEIGHTS[key]?.[m.get(key) ?? ""];
  const scope = m.get("S");
  const pr = m.get("PR");
  const av = weight("AV");
  const ac = weight("AC");
  const ui = weight("UI");
  const c = weight("C");
  const i = weight("I");
  const a = weight("A");
  if (av === undefined || ac === undefined || ui === undefined || c === undefined || i === undefined || a === undefined) return null;
  if ((scope !== "U" && scope !== "C") || (pr !== "N" && pr !== "L" && pr !== "H")) return null;
  const privileges = pr === "N" ? 0.85 : pr === "L" ? (scope === "C" ? 0.68 : 0.62) : scope === "C" ? 0.5 : 0.27;
  const iss = 1 - (1 - c) * (1 - i) * (1 - a);
  const impact = scope === "U" ? 6.42 * iss : 7.52 * (iss - 0.029) - 3.25 * (iss - 0.02) ** 15;
  if (impact <= 0) return 0;
  const exploitability = 8.22 * av * ac * privileges * ui;
  return scope === "U" ? roundUp(Math.min(impact + exploitability, 10)) : roundUp(Math.min(1.08 * (impact + exploitability), 10));
}

const V2: Readonly<Record<string, Readonly<Record<string, number>>>> = {
  AV: { L: 0.395, A: 0.646, N: 1 },
  AC: { H: 0.35, M: 0.61, L: 0.71 },
  Au: { M: 0.45, S: 0.56, N: 0.704 },
  C: { N: 0, P: 0.275, C: 0.66 },
  I: { N: 0, P: 0.275, C: 0.66 },
  A: { N: 0, P: 0.275, C: 0.66 },
};

/** The base score of a CVSS 2.0 vector. Null when it is not one. */
export function scoreV2(vector: string): number | null {
  const m = parts(vector.replace(/^\(|\)$/g, ""));
  const w = (key: string) => V2[key]?.[m.get(key) ?? ""];
  const [av, ac, au, c, i, a] = ["AV", "AC", "Au", "C", "I", "A"].map(w);
  if ([av, ac, au, c, i, a].some((x) => x === undefined)) return null;
  const impact = 10.41 * (1 - (1 - c!) * (1 - i!) * (1 - a!));
  const exploitability = 20 * av! * ac! * au!;
  const f = impact === 0 ? 0 : 1.176;
  return Math.round((0.6 * impact + 0.4 * exploitability - 1.5) * f * 10) / 10;
}

/** A score from a vector a source gives, by `by`. Null when the vector cannot be scored here. */
export function cvssOfVector(vector: string, by: string): Cvss | null {
  const text = vector.trim();
  const v3 = /^CVSS:(3\.[01])\//.exec(text);
  if (v3) {
    const score = scoreV3(text);
    return score === null ? null : { score, vector: text, version: v3[1]!, by };
  }
  if (/^AV:[LAN]\/AC:[HML]\/Au:[MSN]\//.test(text)) {
    const score = scoreV2(text);
    return score === null ? null : { score, vector: text, version: "2.0", by };
  }
  return null;
}
