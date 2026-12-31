import { createHash } from "node:crypto";
import path from "node:path";
import { isRecord, type Severity } from "@autopilot/core";
import { KEPT_LIMITS, LINE_TOO_LONG, cleanCodeLine, isSecretName, repoPath, withoutStrings, type KeptFix, type ReportedFinding } from "@autopilot/core/security";
import { secretHash } from "@autopilot/core/security/node";
import { OPENGREP_RULES } from "./scanners";
import { treeLines } from "./tree-files";

/**
 * Each scanner's report, turned into findings in the engine's shape (ReportedFinding). A report
 * is what a program wrote after reading code nobody has vetted, so it is read as data: every
 * field is checked for its type, a finding that cannot be read is counted (and then its scanner
 * does not speak for the scan), and nothing in it is run or followed.
 *
 * The formats are the scanners' own, as their documentation gives them:
 * - Gitleaks: its JSON report, a list of findings (RuleID, Description, File, StartLine, Secret…).
 * - Trivy: its JSON report of misconfigurations (Results[].Misconfigurations[]).
 * - Opengrep: Semgrep's JSON output (results[], errors[]).
 * - zizmor: SARIF 2.1.0 (runs[].results[], with the rules in runs[].tool.driver.rules).
 *
 * A secret's value is read from Gitleaks' report only to be hashed with the repository's salt,
 * and is dropped there: the finding keeps the rule, the file, the line and the hash, and
 * nothing of the line itself.
 */

/** A finding as read, with the last line it covers, for its evidence and its anchor. */
export interface Draft {
  finding: ReportedFinding;
  endLine: number | null;
}

export interface Parsed {
  drafts: Draft[];
  /** Whether the whole report was read. */
  ok: boolean;
  /** What went wrong or was left out, in a line. Never a word of the report itself. */
  note: string;
  /** How many findings could not be read. */
  unread: number;
}

const str = (value: unknown): string => (typeof value === "string" ? value : "");
const line = (value: unknown): number | null =>
  typeof value === "number" && Number.isInteger(value) && value >= 1 && value <= 100_000_000 ? value : null;

/** A path a scanner wrote, as a path from the tree's root. Null when it is outside the tree, or no path. */
export function pathInTree(raw: string, tree: string): string | null {
  let text = raw.trim();
  if (text.startsWith("file://")) {
    try {
      text = decodeURIComponent(new URL(text).pathname);
    } catch {
      return null;
    }
  }
  if (path.isAbsolute(text)) {
    const rel = path.relative(tree, text);
    if (rel.startsWith("..") || path.isAbsolute(rel)) return null;
    text = rel;
  }
  return repoPath(text.split(path.sep).join("/"), KEPT_LIMITS.path);
}

const parse = (text: string): unknown => {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
};

const failed = (note: string): Parsed => ({ drafts: [], ok: false, note, unread: 0 });

const SECRET_CWE = "CWE-798";

/** Gitleaks' rule that goes by a name and a value's randomness, not by a known token's shape. */
const GENERIC_SECRET_RULE = "generic-api-key";

/**
 * Files a package manager writes and fills with checksums. Beside a package named after auth, a
 * key or a token, a checksum reads as a key to the generic rule. Gitleaks leaves out the lock
 * files it knows by itself; these are all of them, by their exact names.
 */
const LOCK_FILES = new Set(
  [
    "Podfile.lock",
    "Manifest.lock",
    "Gemfile.lock",
    "gems.locked",
    "Cargo.lock",
    "composer.lock",
    "pubspec.lock",
    "mix.lock",
    "flake.lock",
    "uv.lock",
    "pdm.lock",
    "poetry.lock",
    "Pipfile.lock",
    "bun.lock",
    "deno.lock",
    "yarn.lock",
    "package-lock.json",
    "npm-shrinkwrap.json",
    "pnpm-lock.yaml",
    "packages.lock.json",
    "Chart.lock",
    "conan.lock",
    "shard.lock",
    "renv.lock",
    ".terraform.lock.hcl",
    "Package.resolved",
    "Cartfile.resolved",
    "gradle.lockfile",
    "go.sum",
    "go.work.sum",
  ].map((name) => name.toLowerCase()),
);

/** The bytes of the digests lock files carry: MD5, SHA-1, SHA-224, SHA-256, SHA-384, SHA-512. */
const DIGEST_BYTES = new Set([16, 20, 28, 32, 48, 64]);
/** What lock files write before a digest: `sha512-`, `sha1-`, `sha256:`, Go's `h1:`, Terraform's `zh:`, and the like. */
const DIGEST_PREFIX = /^(?:sha(?:1|224|256|384|512)|md5|blake2b|blake3|h1|zh)[-:=]/i;
/** The fields lock files keep checksums in, just before the value: integrity, checksum, hash, sha…, digest. */
const CHECKSUM_FIELD = /(?:^|[^A-Za-z0-9])(?:integrity|checksums?|[A-Za-z]*hash(?:es)?|sha\d*|shasum|digest)["']?\s*[:=]?\s*["'{]?\s*$/i;

/**
 * Whether a value has a digest's shape: hex of 32, 40, 56, 64, 96 or 128 characters (MD5, SHA-1
 * and git revisions, SHA-224, SHA-256, SHA-384, SHA-512), or base64, standard or url-safe, with
 * or without padding, of those digests' bytes (27-28, 43-44, 64, 86-88 characters), or anything
 * of the kind after a digest's prefix. What each file in LOCK_FILES writes is one of these.
 */
function digestShaped(value: string): boolean {
  if (DIGEST_PREFIX.test(value)) return /^[A-Za-z0-9+/=_-]{16,}$/.test(value.replace(DIGEST_PREFIX, ""));
  if (/^[0-9a-f]+$/i.test(value)) return DIGEST_BYTES.has(value.length / 2);
  if (!/^[A-Za-z0-9+/_-]+={0,2}$/.test(value)) return false;
  const bytes = Math.floor((value.replace(/=+$/, "").length * 3) / 4);
  return DIGEST_BYTES.has(bytes);
}

/**
 * Whether what the generic rule found in a lock file is a checksum: the value has a digest's
 * shape (or the match a digest's prefix right before it), or it sits in a field lock files keep
 * checksums in, unless that field's own name reads like a secret's (`password_hash`): there
 * only a digest's shape counts. Decided from Gitleaks' own match and value, here: the value goes no further.
 * A real key that happens to have a digest's shape (32 or 40 hex, say) in a lock file is
 * dropped with the checksums: accepted, as the price of not flooding Security with them.
 */
export function isChecksum(value: string, match: string): boolean {
  // The value Gitleaks names; where it names none, the match, whose last word is the value.
  const token = value.match(/([A-Za-z0-9+/=_:-]{16,})["'}\s,;]*$/)?.[1] ?? value;
  if (digestShaped(token)) return true;
  const text = match || value;
  const at = text.lastIndexOf(token);
  const before = at === -1 ? "" : text.slice(0, at);
  if (DIGEST_PREFIX.test(`${before.match(/[A-Za-z0-9]+[-:=]$/)?.[0] ?? ""}x`) && digestShaped(`sha256-${token}`)) return true;
  // A field whose own name reads like a secret's (password_hash, token_hash) holds a checksum only when its value is a digest.
  const field = before.match(/([A-Za-z0-9_$.-]+)["']?\s*[:=]?\s*["'{]?\s*$/)?.[1] ?? "";
  return CHECKSUM_FIELD.test(before) && !isSecretName(field);
}

/** Whether a path in the tree is a package manager's lock file. */
export const isLockFile = (file: string): boolean => LOCK_FILES.has(file.slice(file.lastIndexOf("/") + 1).toLowerCase());

/**
 * Gitleaks' JSON report. Each finding is one secret at one place; its value is hashed with the
 * salt into the finding's anchor, so that one secret found in two files is one finding, and the
 * value goes no further than this function. What the generic rule finds in a lock file is left
 * out: see LOCK_FILES.
 */
export function readGitleaks(text: string, tree: string, salt: string): Parsed {
  const raw = parse(text);
  if (!Array.isArray(raw)) return failed("Its report could not be read.");
  const drafts: Draft[] = [];
  let unread = 0;
  for (const one of raw) {
    if (!isRecord(one)) {
      unread += 1;
      continue;
    }
    const where = pathInTree(str(one.File), tree);
    const rule = str(one.RuleID).trim();
    // The value, or the whole match where the rule names no group for it. Only its hash is kept.
    const value = str(one.Secret) || str(one.Match);
    if (where === null || rule === "" || value === "") {
      unread += 1;
      continue;
    }
    // A checksum in a lock file is no secret. Anything else there, a token of a known shape or a key in its metadata, still is one.
    if (rule === GENERIC_SECRET_RULE && isLockFile(where) && isChecksum(value, str(one.Match))) continue;
    const anchor = secretHash(salt, value);
    drafts.push({
      finding: {
        kind: "secret",
        severity: "high",
        title: str(one.Description) || rule,
        detail: "",
        why: null,
        place: { path: where, line: line(one.StartLine), commit: null, note: null, lines: null },
        image: null,
        vulnerability: null,
        rule: { id: rule, name: str(one.Description).slice(0, KEPT_LIMITS.title) || rule, url: null, cwes: [SECRET_CWE] },
        anchor,
        fix: null,
        source: { key: "gitleaks", ref: rule, url: null },
      },
      // Its file's lines are never read for it: this is only for the evidence of other findings (withEvidence).
      endLine: line(one.EndLine),
    });
  }
  return { drafts, ok: unread === 0, note: unread > 0 ? `${unread} of its findings could not be read.` : "", unread };
}

const WORDS: Readonly<Record<string, Severity>> = {
  CRITICAL: "critical",
  HIGH: "high",
  ERROR: "high",
  MEDIUM: "medium",
  MODERATE: "medium",
  WARNING: "medium",
  LOW: "low",
  INFO: "info",
  INFORMATIONAL: "info",
  NOTE: "low",
  UNKNOWN: "info",
};

const severityOf = (word: unknown, otherwise: Severity): Severity => WORDS[str(word).toUpperCase()] ?? otherwise;

const fixOf = (text: string): KeptFix | null => (text.trim() ? { steps: [{ text: text.trim().slice(0, KEPT_LIMITS.step), command: null }], by: "source" } : null);

const httpsOf = (value: unknown): string | null => {
  const text = str(value);
  return text.startsWith("https://") ? text : null;
};

const cwesIn = (value: unknown): string[] => {
  const all = Array.isArray(value) ? value.map(str) : [str(value)];
  return [...new Set(all.flatMap((text) => text.toUpperCase().match(/CWE-\d{1,6}/g) ?? []))].slice(0, KEPT_LIMITS.cwes);
};

/** Trivy's JSON report of a tree's misconfigurations: a Dockerfile's, for an image. */
export function readTrivyConfig(text: string, tree: string): Parsed {
  const raw = parse(text);
  if (!isRecord(raw)) return failed("Its report could not be read.");
  const results = raw.Results === undefined || raw.Results === null ? [] : raw.Results;
  if (!Array.isArray(results)) return failed("Its report could not be read.");
  const drafts: Draft[] = [];
  let unread = 0;
  for (const result of results) {
    if (!isRecord(result)) {
      unread += 1;
      continue;
    }
    const target = pathInTree(str(result.Target), tree);
    for (const one of Array.isArray(result.Misconfigurations) ? result.Misconfigurations : []) {
      if (!isRecord(one)) {
        unread += 1;
        continue;
      }
      if (one.Status !== undefined && one.Status !== "FAIL") continue;
      const id = str(one.AVDID) || str(one.ID);
      if (target === null || id === "") {
        unread += 1;
        continue;
      }
      const cause = isRecord(one.CauseMetadata) ? one.CauseMetadata : {};
      const title = str(one.Title) || id;
      drafts.push({
        finding: {
          kind: "image",
          severity: severityOf(one.Severity, "medium"),
          title,
          detail: [str(one.Description), str(one.Message)].filter(Boolean).join("\n\n"),
          why: null,
          place: { path: target, line: line(cause.StartLine), commit: null, note: null, lines: null },
          image: null,
          vulnerability: null,
          rule: { id, name: title.slice(0, KEPT_LIMITS.title), url: httpsOf(one.PrimaryURL), cwes: [] },
          anchor: "",
          fix: fixOf(str(one.Resolution)),
          source: { key: "trivy", ref: str(one.ID) || id, url: httpsOf(one.PrimaryURL) },
        },
        endLine: line(cause.EndLine),
      });
    }
  }
  return { drafts, ok: unread === 0, note: unread > 0 ? `${unread} of its findings could not be read.` : "", unread };
}

/** A rule's id, in words: "javascript.express.security.injection.tainted-sql" is "tainted sql". */
const ruleWords = (id: string): string => (id.split(".").pop() ?? id).replace(/[-_]+/g, " ").trim() || id;

/**
 * Opengrep names a rule by the folder it was read from, then its own id: under the image's
 * rules folder that is "opt.autopilot.scanners.opengrep-rules.python.lang.security.audit.x".
 * Where the image keeps its rules says nothing of the rule, and would change every finding's
 * rule id if the folder moved: the rule is known by the rest, "python.lang.security.audit.x".
 */
const RULES_PREFIX = `${OPENGREP_RULES.replace(/^\/+/, "").split("/").join(".")}.`;
export const opengrepRuleId = (id: string): string => (id.startsWith(RULES_PREFIX) && id.length > RULES_PREFIX.length ? id.slice(RULES_PREFIX.length) : id);

const firstSentence = (text: string): string => {
  const flat = text.replace(/\s+/g, " ").trim();
  const end = flat.search(/[.!?](\s|$)/);
  return (end === -1 ? flat : flat.slice(0, end + 1)).slice(0, KEPT_LIMITS.title);
};

/**
 * Opengrep's JSON output. Only rules about security count: the rules it is given hold others
 * too (correctness, performance, style), and those are no finding of Security's. An error of
 * its own (level "error") means it did not finish; a file it could not parse (a warning) is
 * said in the note.
 */
/**
 * Why Opengrep stopped, as its report says: the errors it lists, each by its type and the first
 * line of its message. It writes a report even when it fails, with the reason in it. Empty when
 * there is no report or no error in it. Findings are never in this.
 */
export function opengrepErrors(text: string): string {
  const raw = parse(text);
  if (!isRecord(raw) || !Array.isArray(raw.errors)) return "";
  const said = raw.errors.filter(isRecord).map((error) => {
    const message = str(error.message).split("\n").find((line) => line.trim() !== "")?.trim() ?? "";
    const type = Array.isArray(error.type) ? str(error.type[0]) : str(error.type);
    return [type, message].filter(Boolean).join(": ");
  });
  return [...new Set(said.filter(Boolean))].slice(0, 5).join(" | ");
}

export function readOpengrep(text: string, tree: string): Parsed {
  const raw = parse(text);
  if (!isRecord(raw) || !Array.isArray(raw.results)) return failed("Its report could not be read.");
  const errors = Array.isArray(raw.errors) ? raw.errors.filter(isRecord) : [];
  const fatal = errors.filter((error) => str(error.level).toLowerCase() === "error").length;
  const drafts: Draft[] = [];
  let unread = 0;
  for (const one of raw.results) {
    if (!isRecord(one) || !isRecord(one.extra) || !isRecord(one.start)) {
      unread += 1;
      continue;
    }
    const metadata = isRecord(one.extra.metadata) ? one.extra.metadata : {};
    const category = str(metadata.category).toLowerCase();
    if (category !== "" && category !== "security") continue;
    const id = opengrepRuleId(str(one.check_id));
    const where = pathInTree(str(one.path), tree);
    if (id === "" || where === null) {
      unread += 1;
      continue;
    }
    const message = str(one.extra.message);
    const references = Array.isArray(metadata.references) ? metadata.references : [];
    const url = httpsOf(metadata.source) ?? httpsOf(references.find((ref) => httpsOf(ref) !== null));
    drafts.push({
      finding: {
        kind: "code",
        severity: severityOf(one.extra.severity, "medium"),
        title: firstSentence(message) || ruleWords(id),
        detail: message,
        why: null,
        place: { path: where, line: line(one.start.line), commit: null, note: null, lines: null },
        image: null,
        vulnerability: null,
        rule: { id, name: ruleWords(id).slice(0, KEPT_LIMITS.title), url, cwes: cwesIn(metadata.cwe) },
        anchor: "",
        fix: null,
        source: { key: "opengrep", ref: id, url },
      },
      endLine: isRecord(one.end) ? line(one.end.line) : null,
    });
  }
  const skipped = errors.length - fatal;
  const notes = [
    fatal > 0 ? `It stopped with ${fatal} error${fatal === 1 ? "" : "s"}.` : "",
    skipped > 0 ? `${skipped} file${skipped === 1 ? "" : "s"} or rule${skipped === 1 ? "" : "s"} could not be read.` : "",
    unread > 0 ? `${unread} of its findings could not be read.` : "",
  ];
  return { drafts, ok: fatal === 0 && unread === 0, note: notes.filter(Boolean).join(" "), unread };
}

/** zizmor's SARIF. A rule's words come from the rules SARIF lists with the results. */
export function readZizmor(text: string, tree: string): Parsed {
  const raw = parse(text);
  if (!isRecord(raw) || !Array.isArray(raw.runs)) return failed("Its report could not be read.");
  const drafts: Draft[] = [];
  let unread = 0;
  for (const run of raw.runs) {
    if (!isRecord(run)) {
      unread += 1;
      continue;
    }
    const driver = isRecord(run.tool) && isRecord(run.tool.driver) ? run.tool.driver : {};
    const rules = new Map<string, Record<string, unknown>>();
    for (const rule of Array.isArray(driver.rules) ? driver.rules : []) if (isRecord(rule) && typeof rule.id === "string") rules.set(rule.id, rule);
    for (const one of Array.isArray(run.results) ? run.results : []) {
      if (!isRecord(one)) {
        unread += 1;
        continue;
      }
      const id = str(one.ruleId);
      const location = Array.isArray(one.locations) && isRecord(one.locations[0]) ? one.locations[0] : {};
      const physical = isRecord(location.physicalLocation) ? location.physicalLocation : {};
      const artifact = isRecord(physical.artifactLocation) ? physical.artifactLocation : {};
      const region = isRecord(physical.region) ? physical.region : {};
      let uri = str(artifact.uri);
      try {
        uri = uri.startsWith("file://") ? uri : decodeURIComponent(uri);
      } catch {
        // Kept as written.
      }
      const where = pathInTree(uri, tree);
      if (id === "" || where === null) {
        unread += 1;
        continue;
      }
      const rule = rules.get(id) ?? {};
      const short = isRecord(rule.shortDescription) ? str(rule.shortDescription.text) : "";
      const full = isRecord(rule.fullDescription) ? str(rule.fullDescription.text) : "";
      const message = isRecord(one.message) ? str(one.message.text) : "";
      const properties = isRecord(one.properties) ? one.properties : {};
      const said = properties["zizmor/severity"] ?? properties.severity;
      const url = httpsOf(rule.helpUri);
      const name = short || str(rule.name) || id.replace(/^zizmor\//, "");
      drafts.push({
        finding: {
          kind: "workflow",
          severity: said !== undefined ? severityOf(said, "medium") : severityOf(one.level, "medium"),
          title: name.slice(0, KEPT_LIMITS.title),
          detail: [message, full].filter(Boolean).join("\n\n"),
          why: null,
          place: { path: where, line: line(region.startLine), commit: null, note: null, lines: null },
          image: null,
          vulnerability: null,
          rule: { id, name: name.slice(0, KEPT_LIMITS.title), url, cwes: [] },
          anchor: "",
          fix: null,
          source: { key: "zizmor", ref: id, url },
        },
        endLine: line(region.endLine),
      });
    }
  }
  return { drafts, ok: unread === 0, note: unread > 0 ? `${unread} of its findings could not be read.` : "", unread };
}

/** Lines of evidence kept around a finding: three before, and up to the most a place keeps. */
const AROUND = 3;

/** What a line of evidence reads when the secret scanner found something on it: its number is kept, its text never. */
export const SECRET_LINE_NOT_KEPT = "[not kept: a secret was found on this line]";

/** The CWEs of a hard-coded credential: of a password (259), a key (321), or any (798). */
const HARD_CODED = new Set(["CWE-798", "CWE-259", "CWE-321"]);

/**
 * A finding's evidence and anchor, from the tree as it was scanned: the lines around it, each
 * cleaned (nothing credential-shaped is kept, no quoted value given to a name that reads
 * like a secret, and no string at all on a line that names a secret), and a hash of the lines it covers, which tells it from another finding of its
 * rule in the same file and stays the same when lines move. A secret is never given either:
 * nothing of its file is read for it. Beyond the cleaning, in the evidence of the others:
 * - a line the secret scanner found something on in this scan is kept as its number and
 *   SECRET_LINE_NOT_KEPT, never its text;
 * - a finding about a hard-coded credential (HARD_CODED) keeps its lines with the content of
 *   every string literal taken out: the credential is likely one of them.
 */
export async function withEvidence(tree: string, drafts: readonly Draft[]): Promise<ReportedFinding[]> {
  const files = new Map<string, string[] | null>();
  const out: ReportedFinding[] = [];
  // Each line the secret scanner found something on, by its file.
  const secretLines = new Map<string, Set<number>>();
  for (const { finding, endLine } of drafts) {
    if (finding.kind !== "secret" || finding.place.line === null) continue;
    const lines = secretLines.get(finding.place.path) ?? new Set<number>();
    const last = Math.min(Math.max(finding.place.line, endLine ?? finding.place.line), finding.place.line + 1_000);
    for (let n = finding.place.line; n <= last; n++) lines.add(n);
    secretLines.set(finding.place.path, lines);
  }
  for (const { finding, endLine } of drafts) {
    const start = finding.place.line;
    if (finding.kind === "secret" || finding.vulnerability !== null || start === null) {
      out.push(finding);
      continue;
    }
    if (!files.has(finding.place.path)) files.set(finding.place.path, await treeLines(tree, finding.place.path));
    const lines = files.get(finding.place.path) ?? null;
    if (lines === null || start > lines.length) {
      out.push(finding);
      continue;
    }
    const end = Math.max(start, Math.min(endLine ?? start, lines.length));
    const covered = lines.slice(start - 1, end).map((text) => text.trim().replace(/\s+/g, " ")).join("\n");
    const anchor = createHash("sha256").update(`${finding.rule?.id ?? ""}\n${covered}`).digest("hex").slice(0, 20);
    const first = Math.max(1, start - AROUND);
    const last = Math.min(lines.length, first + KEPT_LIMITS.lines - 1, end + AROUND);
    const secrets = secretLines.get(finding.place.path);
    const hardCoded = (finding.rule?.cwes ?? []).some((cwe) => HARD_CODED.has(cwe));
    const evidence = [];
    for (let n = first; n <= last; n++) {
      const raw = lines[n - 1] ?? "";
      const text = secrets?.has(n) ? SECRET_LINE_NOT_KEPT : evidenceLine(raw, hardCoded);
      evidence.push({ n, text, hit: n >= start && n <= end });
    }
    out.push({ ...finding, anchor, place: { ...finding.place, lines: evidence } });
  }
  return out;
}

/**
 * A line of the file as evidence (cleanCodeLine), its strings taken out for a hard-coded
 * credential. Whether it is too long to be read whole is asked of the line as it stands in the
 * file, before anything is taken out of it: a long string taken out would shorten it, and what
 * is left would be kept as if it had been read whole.
 */
function evidenceLine(raw: string, hardCoded: boolean): string {
  const clean = cleanCodeLine(raw, KEPT_LIMITS.line);
  return hardCoded && clean !== LINE_TOO_LONG ? cleanCodeLine(withoutStrings(raw), KEPT_LIMITS.line) : clean;
}
