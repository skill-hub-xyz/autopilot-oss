import { mkdir, rm } from "node:fs/promises";
import path from "node:path";
import {
  MAX_IMAGES_SHOWN,
  OSV,
  PULL_CHECK_BYTES,
  SCAN_MATCH_AGAIN,
  readPullAnswer,
  readPullStart,
  type DataForWorker,
  type Inventory,
  type PullCheckAnswer,
  type PullBase,
  type PullCheckAsk,
  type PullCheckStart,
  type ReportedFinding,
  type ScannerRun,
} from "@autopilot/core/security";
import type { FindingRow } from "@autopilot/core/screens";
import { HttpError } from "@autopilot/connectors/http";
import type { SecurityCalls } from "../control";
import type { ExecResult } from "../exec";
import { piecesFor } from "../modes/scan";
import { PieceChanged, fetchPieces, type Download } from "../security/data-files";
import { fromsOfTree } from "../security/images/from";
import { byPressing, ecosystemsOf, lookedBy, matchInventory, scanTree, type TreeScanned } from "../security/scan-tree";
import { NO_SCANNER_USER, layOut, type ScannerHost } from "../security/scanner";
import type { GitOptions, StepKit } from "./kit";

/**
 * A coding run's check of its own change, before its pull request is opened.
 *
 * Where it goes in the run (runner.ts): after the change is committed in the runner's clone
 * (step 4), and before the fix is explained (step 5), which stays the last step before the
 * pull request. It is the one place the runner is edited for it: one call to checkBeforePull,
 * whose text is added to the pull request's description.
 *
 * What it does: it asks the control function whether the repository is checked at all, and
 * for what the scan needs (control.say, PullCheckAsk "start"); when the answer is no, it does
 * nothing else at all. Otherwise it copies the new commit out of the runner's own clone into a
 * tree of its own, without its history, and scans that (scanTree in security/scan-tree.ts, as
 * the scanners' user, with the data's pieces fetched as a scan fetches them); then it hands in
 * what it found (PullCheckAsk "found"), to be told what of it the change brings in. That goes
 * into the pull request's description. Data gathered again meanwhile (409 SCAN_MATCH_AGAIN)
 * is fetched, and the packages matched again, as a scan does.
 *
 * The base images are not read in the check (no `images` is given to scanTree): their names, and
 * whether each ships, are sent from the Dockerfiles, and the control function says from the last
 * scan what a shipping stage moved onto them brings (pullBaseNotes). Reading one
 * downloads it, often hundreds of megabytes, and lists and matches it, which takes minutes a
 * run's check does not have, from registries that limit pulls without a sign-in. A pull request
 * that moves a base is read by the repository's next scan once it is merged: that scan is the
 * proof its ticket names, and it closes the CVEs the move removed.
 *
 * Nothing in it ends the run or holds the pull request back: a check that cannot be made, or
 * that the control function does not take, is said in a line, and the pull request is opened
 * all the same. The merge is the gate. A secret's value never leaves scanTree, and what is
 * sent carries no line of any file.
 */
export interface PullCheckInput {
  /** owner/name */
  repo: string;
  /** The runner's own clone, with the change committed. */
  trusted: string;
  commit: string;
  /** Everything has ended by this time (epoch milliseconds). */
  until: number;
}

/** What the check needs of the run: the scanners' user, a folder of its own, the runner's git, and the control function. */
export interface PullCheckHost extends ScannerHost {
  control: Partial<Pick<SecurityCalls, "say">>;
  /** A folder the runner owns: the check works in a folder of its own under it. */
  workDir: string;
  /** git as the runner. Throws when git fails. */
  git(cwd: string | undefined, args: string[], options: GitOptions): Promise<ExecResult>;
}

/** How a check ended. */
export type PullCheckOutcome =
  | { kind: "off" }
  | { kind: "failed"; why: string }
  | { kind: "checked"; commit: string; answer: PullCheckAnswer };

/** A check has this long at most, whatever the run has left. */
export const PULL_CHECK_MS = 10 * 60_000;
/** Below this much time, no check is started. */
const LEAST_MS = 60_000;
/** Time kept back for handing in what was found. */
const HAND_IN_MS = 30_000;
/** How many times the data may change under one check before it gives up. */
const MATCH_TRIES = 3;

const isMatchAgain = (error: unknown): boolean => error instanceof HttpError && error.status === 409 && error.bodySnippet.includes(SCAN_MATCH_AGAIN);

/** Why a check stopped, in a line of our own: nothing a scanner or a file said. */
class CheckStopped extends Error {}

/** What is sent of a finding: no lines of any file, which are not needed to tell what is new. */
const bare = (finding: ReportedFinding): ReportedFinding => ({ ...finding, place: { ...finding.place, lines: null } });

/** The "found" call: the most pressing findings, as many as fit a call, and how many more there are. */
export function foundAsk(commit: string, scanned: Pick<TreeScanned, "scanners" | "findings" | "leftOut" | "data">, max = PULL_CHECK_BYTES, bases: PullBase[] = []): PullCheckAsk {
  const ask = { what: "found" as const, commit, data: scanned.data, scanners: scanned.scanners, findings: [] as ReportedFinding[], more: 0, ...(bases.length > 0 ? { bases } : {}) };
  let used = Buffer.byteLength(JSON.stringify({ ...ask, more: 10_000_000 }));
  const sorted = [...scanned.findings].sort(byPressing).map(bare);
  for (const finding of sorted) {
    const size = Buffer.byteLength(JSON.stringify(finding)) + 1;
    if (used + size > max) break;
    used += size;
    ask.findings.push(finding);
  }
  ask.more = sorted.length - ask.findings.length + scanned.leftOut;
  return ask;
}

/** The base images a tree's Dockerfiles name, each once, shipping when any stage that ships starts from it. Never throws. */
export async function basesOf(tree: string): Promise<PullBase[]> {
  const out: PullBase[] = [];
  try {
    for (const from of await fromsOfTree(tree)) {
      if (!from.ref) continue;
      const same = out.find((one) => one.image === from.ref!.shown && one.platform === from.platform);
      if (same) same.ships ||= from.ships;
      else if (out.length < MAX_IMAGES_SHOWN) out.push({ image: from.ref.shown, platform: from.platform, ships: from.ships });
    }
  } catch {
    return [];
  }
  return out;
}

/** The scan, with OSV's part matched again: the other scanners' findings as they were. */
function withMatches(scanned: TreeScanned, run: ScannerRun, matched: ReportedFinding[], data: string | null): TreeScanned {
  const scanners = [...scanned.scanners.filter((one) => one.key !== OSV), run];
  const findings = [...scanned.findings.filter((finding) => finding.source.key !== OSV), ...matched];
  return { ...scanned, scanners, findings, data, looked: lookedBy(scanners) };
}

/**
 * Checks the run's own change. Never throws: whatever goes wrong is the outcome "failed", with
 * a line that says why, and the control function is told so when it can be.
 */
export async function checkOwnChange(
  host: PullCheckHost,
  input: PullCheckInput,
  options: { download?: Download; started?: () => void } = {},
): Promise<PullCheckOutcome> {
  const say = host.control.say;
  if (!say) return { kind: "off" };

  let start: PullCheckStart | null;
  try {
    start = readPullStart(await say({ what: "start" } satisfies PullCheckAsk));
  } catch (error) {
    host.log.step(`The security check was not started: ${describeError(host, error)}`);
    return { kind: "failed", why: "The control function could not be asked whether to check it." };
  }
  if (start === null) return { kind: "failed", why: "The control function's answer could not be read." };
  if (!start.check) return { kind: "off" };
  options.started?.();

  const tell = async (why: string): Promise<PullCheckOutcome> => {
    await say({ what: "failed", commit: input.commit, note: why } satisfies PullCheckAsk).catch(() => undefined);
    return { kind: "failed", why };
  };

  if (!host.scanner) return await tell(NO_SCANNER_USER);
  const until = Math.min(input.until, host.now() + PULL_CHECK_MS);
  if (until - host.now() < LEAST_MS) return await tell("There was no time left in the run to check it.");

  const root = path.join(host.workDir, "pull-check");
  try {
    return await checked(host, input, start, root, until - HAND_IN_MS, options);
  } catch (error) {
    if (error instanceof CheckStopped) return await tell(error.message);
    host.log.step(`The security check could not be made: ${describeError(host, error)}`);
    return await tell("The check could not be made.");
  } finally {
    await rm(root, { recursive: true, force: true }).catch(() => undefined);
  }
}

async function checked(
  host: PullCheckHost,
  input: PullCheckInput,
  first: Extract<PullCheckStart, { check: true }>,
  root: string,
  until: number,
  options: { download?: Download },
): Promise<PullCheckOutcome> {
  const say = host.control.say!;
  let start = first;
  // The scanners stop by the check's own time, not by the run's.
  const scanHost: ScannerHost = { exec: host.exec, log: host.log, path: host.path, scanner: host.scanner, deadlineAt: until, now: () => host.now() };

  await mkdir(root, { recursive: true, mode: 0o700 });
  const folders = await layOut(scanHost, root);

  // The commit, copied out of the runner's clone into a tree with no history and no link back:
  // a scanner sees the change's files and nothing else, and cannot touch the clone.
  const gitDir = path.join(root, "git");
  const what = (doing: string) => ({ what: doing, timeoutMs: Math.max(1_000, Math.min(2 * 60_000, until - host.now())) });
  try {
    await host.git(undefined, ["init", "--quiet", `--separate-git-dir=${gitDir}`, folders.tree], what("Preparing the check's copy"));
    await host.git(folders.tree, ["fetch", "--quiet", "--no-tags", "--depth", "1", "--", input.trusted, input.commit], what("Copying the change"));
    await host.git(folders.tree, ["checkout", "--quiet", "--detach", input.commit], what("Checking out the change"));
  } catch {
    throw new CheckStopped("The change could not be copied for the check.");
  }
  await rm(path.join(folders.tree, ".git"), { force: true });
  await rm(gitDir, { recursive: true, force: true });

  const timeoutMs = 5 * 60_000;
  /** Asks for the start again: the newest data, with fresh addresses. */
  const again = async (): Promise<void> => {
    const read = readPullStart(await say({ what: "start" } satisfies PullCheckAsk));
    if (read === null || !read.check || read.repoId !== start.repoId) throw new CheckStopped("The control function stopped answering for the check.");
    start = read;
  };
  /** The data's pieces for these ecosystems, in the data folder. The data's version, or null when there is none. */
  const fetchData = async (ecosystems: readonly string[]): Promise<string | null> => {
    for (let attempt = 0; ; attempt++) {
      const data: DataForWorker | null = start.data;
      if (!data) return null;
      try {
        await fetchPieces(folders.data, data, piecesFor(data, ecosystems), { download: options.download, timeoutMs });
        return data.manifest.version;
      } catch (error) {
        if (!(error instanceof PieceChanged) || attempt >= 2) throw error;
        await again();
      }
    }
  };

  let scanned = await scanTree(scanHost, folders, {
    repo: input.repo,
    commit: input.commit,
    sources: start.sources,
    data: start.data?.manifest.version ?? null,
    ready: fetchData,
    salt: start.salt,
    until,
  });

  // The base images the change names, and whether each ships: read from its Dockerfiles, not downloaded.
  const bases = await basesOf(folders.tree);

  for (let attempt = 1; ; attempt++) {
    let answered: unknown;
    try {
      answered = await say(foundAsk(input.commit, scanned, PULL_CHECK_BYTES, bases));
    } catch (error) {
      if (!isMatchAgain(error) || attempt >= MATCH_TRIES) {
        host.log.step(`The security check's report was not taken: ${describeError(host, error)}`);
        throw new CheckStopped("The control function did not take what the check found.");
      }
      if (!scanned.inventory) {
        throw new CheckStopped("The vulnerability data was gathered again while the change was checked, and its packages could not be listed to match against it.");
      }
      // The data was gathered again while the check ran: match the same packages against it.
      host.log.step("The vulnerability data changed while the change was checked: matching again");
      await again();
      const inventory: Inventory = scanned.inventory;
      const version = await fetchData(ecosystemsOf(inventory.packages));
      const matched = await matchInventory(folders.data, version, inventory);
      scanned = withMatches(scanned, matched.run, matched.findings, matched.data);
      continue;
    }
    const answer = readPullAnswer(answered);
    if (answer === null) throw new CheckStopped("The control function's answer could not be read.");
    return { kind: "checked", commit: input.commit, answer };
  }
}

function describeError(host: Pick<ScannerHost, "log">, error: unknown): string {
  return host.log.cleanTail(error instanceof Error ? error.message : String(error), 300);
}

// --- what the pull request says ---------------------------------------------------------

/** A text as plain words in Markdown: nothing in it is a link, a mention, markup or HTML. */
function plain(text: string): string {
  return text
    .replace(/[\u0000-\u001f\u007f]+/g, " ")
    .replace(/[\\`*_{}[\]()<>#+!|~]/g, (char) => `\\${char}`)
    .replace(/@/g, "@​")
    .replace(/:\/\//g, ":​//")
    .trim();
}

/** A name in a code span: a package, a version, a path. */
const code = (text: string): string => `\`${text.replace(/[`\u0000-\u001f\u007f]/g, "")}\``;

const SEVERITY: Record<FindingRow["severity"], string> = { critical: "Critical", high: "High", medium: "Medium", low: "Low", info: "Info" };

function rowLine(row: FindingRow): string {
  const parts = [`**${SEVERITY[row.severity]}${row.score !== null ? ` ${row.score.toFixed(1)}` : ""}**`];
  if (row.exploited) parts.push("known exploited");
  parts.push(row.cve ? `${row.cve}: ${plain(row.title)}` : plain(row.title));
  if (row.package) {
    const fixed = row.package.fixed ? `, fixed in ${code(row.package.fixed)}` : "";
    parts.push(`${code(`${row.package.name}${row.package.found ? `@${row.package.found}` : ""}`)}${fixed}`);
  }
  if (row.place) parts.push(code(`${row.place.path}${row.place.line !== null ? `:${row.place.line}` : ""}`));
  return `- ${parts.join(" · ")}`;
}

/** What the check says in the pull request's description. Empty when there was no check. */
export function pullCheckSection(outcome: PullCheckOutcome): string {
  if (outcome.kind === "off") return "";
  const lines = ["### Security check", ""];
  if (outcome.kind === "failed") {
    lines.push(`The security check of this change could not be made: ${plain(outcome.why)} The pull request is opened all the same.`);
    return lines.join("\n");
  }
  const { answer, commit } = outcome;
  const total = answer.fresh.length + answer.more;
  if (total === 0) {
    lines.push(`Nothing new: the scanners found nothing this change brings in, at ${code(commit.slice(0, 7))}.`);
  } else {
    lines.push(`This change brings in ${total} finding${total === 1 ? "" : "s"} that the repository does not have open, at ${code(commit.slice(0, 7))}:`, "");
    for (const row of answer.fresh) lines.push(rowLine(row));
    if (answer.more > 0) lines.push(`- and ${answer.more} more.`);
  }
  if (answer.notes.length > 0) {
    lines.push("", "Not complete:");
    for (const note of answer.notes) lines.push(`- ${plain(note)}`);
  }
  return lines.join("\n");
}

/**
 * The runner's one call (runner.ts, between the commit and the explanation): checks the change,
 * and gives the text for the pull request's description, with a blank line before it, or ""
 * when the repository is not checked. It never throws and never stops the run.
 */
export async function checkBeforePull(kit: Pick<StepKit, "ctx" | "events" | "git">, input: PullCheckInput): Promise<string> {
  const { ctx } = kit;
  const host: PullCheckHost = {
    exec: ctx.exec,
    log: ctx.log,
    path: ctx.path,
    scanner: ctx.scanner,
    deadlineAt: ctx.deadlineAt,
    now: () => ctx.now(),
    control: ctx.control,
    workDir: ctx.workDir,
    git: kit.git,
  };
  let outcome: PullCheckOutcome;
  try {
    outcome = await checkOwnChange(host, input, {
      started: () => kit.events.emit({ kind: "run", title: "Checking the change for security", doing: "Running the scanners" }),
    });
  } catch {
    outcome = { kind: "failed", why: "The check could not be made." };
  }
  if (outcome.kind === "off") return "";
  if (outcome.kind === "failed") {
    ctx.log.step(`Security check: ${outcome.why}`);
    kit.events.emit({ kind: "run", title: "The security check could not be made", meta: outcome.why.slice(0, 120), doing: "" });
  } else {
    const total = outcome.answer.fresh.length + outcome.answer.more;
    ctx.log.step(`Security check: ${total} new finding${total === 1 ? "" : "s"} in the change`);
    kit.events.emit({ kind: "run", title: total === 0 ? "Security check: nothing new" : `Security check: ${total} new finding${total === 1 ? "" : "s"}`, doing: "" });
  }
  return `\n\n${pullCheckSection(outcome)}`;
}
