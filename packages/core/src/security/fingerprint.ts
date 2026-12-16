import { createHash } from "node:crypto";
import type { FindingKind } from "../screens/security";
import type { KeptFinding, Rule, Vulnerability } from "./model";
import { advisoryKey, packageKey } from "./names";
import type { ReportedFinding } from "./report";

/**
 * What makes a finding the finding it is, so that it keeps its id from scan to scan and two
 * sources' reports of one thing are one finding.
 *
 * - A known vulnerability: the kind, the package, the file that names it (and the image, for a
 *   package of an image), and the vulnerability. Not the version found: a package moved to
 *   another version that is still affected is the same finding, with what a person said about it.
 *   And not any one id: sources call one vulnerability by different ids, and an advisory gains a
 *   CVE id after it is published. Two reports are the same vulnerability when they share an id.
 * - A secret whose source gives its salted hash: the rule and that hash. One secret is one
 *   finding wherever it is, and its places are listed on it: it is rotated once.
 * - Anything else: the kind, the rule, the file, and the anchor the source gives (a hash of the
 *   offending text). Never the line: lines move.
 *
 * Not browser-safe: it hashes with node:crypto.
 */

/** A hash of parts that cannot run into each other: each is written with its length. */
function hashOf(parts: readonly string[]): string {
  const hash = createHash("sha256");
  for (const part of parts) hash.update(`${Buffer.byteLength(part, "utf8")}:${part}|`);
  return hash.digest("hex").slice(0, 20);
}

/** What identity reads of a finding, reported or kept. */
export interface Identified {
  kind: FindingKind;
  /** The file it is in: a kept finding's first place. */
  path: string;
  image: string | null;
  vulnerability: Pick<Vulnerability, "id" | "cve" | "aliases" | "package"> | null;
  rule: Pick<Rule, "id"> | null;
  anchor: string;
}

export const identifiedReport = (report: ReportedFinding): Identified => ({
  kind: report.kind,
  path: report.place.path,
  image: report.image,
  vulnerability: report.vulnerability,
  rule: report.rule,
  anchor: report.anchor,
});

export const identifiedKept = (finding: KeptFinding): Identified => ({
  kind: finding.kind,
  path: finding.places[0]?.path ?? "",
  image: finding.image,
  vulnerability: finding.vulnerability,
  rule: finding.rule,
  anchor: finding.anchor,
});

export interface Identity {
  /** Findings with the same scope may be the same finding. For anything but a vulnerability, they are. */
  scope: string;
  /** For a vulnerability: every id it goes by, as compared. Two of one scope that share one are the same. */
  ids: string[];
}

export function identityOf(found: Identified): Identity {
  if (found.vulnerability) {
    const { id, cve, aliases, package: pack } = found.vulnerability;
    const ids = [...new Set([id, ...(cve ? [cve] : []), ...aliases].map(advisoryKey))];
    // A package of a base image is the base's, wherever a Dockerfile names it: one finding that
    // lists every FROM, as a secret lists every place it is in. The base, not the file, is what
    // a fix changes.
    if (found.kind === "image" && found.image) {
      return { scope: hashOf(["package", "image", packageKey(pack.ecosystem, pack.name), found.image]), ids };
    }
    return {
      scope: hashOf(["package", found.kind, packageKey(pack.ecosystem, pack.name), found.path, found.image ?? ""]),
      ids,
    };
  }
  const rule = found.rule?.id ?? "";
  if (found.kind === "secret" && found.anchor !== "") return { scope: hashOf(["secret", rule, found.anchor]), ids: [] };
  return { scope: hashOf(["rule", found.kind, rule, found.path, found.anchor]), ids: [] };
}

/** A new finding's fingerprint. For a vulnerability it holds the id it goes by when first seen, and is then kept. */
export function fingerprintOf(identity: Identity, primaryId: string | null): string {
  return hashOf(["finding", identity.scope, primaryId === null ? "" : advisoryKey(primaryId)]);
}

/**
 * What findings that one change fixes have in common, so one ticket covers them: every
 * vulnerability of one package in one file is fixed by one upgrade. Anything else is fixed on
 * its own, and has its fingerprint for its key.
 */
export function fixKeyOf(found: Identified, fingerprint: string): string {
  // Every CVE of one base image is fixed by one change of its FROM: one ticket for the base.
  if (found.vulnerability && found.kind === "image" && found.image) return hashOf(["fix", "base", found.image]);
  return found.vulnerability ? hashOf(["fix", identityOf(found).scope]) : fingerprint;
}

/**
 * The hash of a secret's value that a finding keeps instead of the value: salted, so it tells
 * two secrets apart and says nothing of either. The worker makes it as it reads a scanner's
 * output, uses it as the finding's anchor, and drops the value at once.
 */
export function secretHash(salt: string, value: string): string {
  return createHash("sha256").update(`${salt.length}:${salt}|${value}`).digest("hex").slice(0, 32);
}
