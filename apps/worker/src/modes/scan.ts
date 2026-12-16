import { chmod, mkdir, rm } from "node:fs/promises";
import path from "node:path";
import { isRecord } from "@autopilot/core";
import {
  BASE_IMAGES,
  CVE_INDEX,
  MAX_INVENTORY_BYTES,
  MAX_REPORT_BYTES,
  OSV,
  TRIVY_DB_PIECE,
  SCAN_COMMIT,
  SCAN_MATCH_AGAIN,
  SCAN_REPO,
  SCAN_TITLE,
  osvPieceName,
  readDataManifest,
  readImagesAnswer,
  scanTitle,
  type DataForWorker,
  type Inventory,
  type ReportedFinding,
  type ScanInput,
  type ScanReport,
  type ScanResult,
  type Uploaded,
} from "@autopilot/core/security";
import { SOURCE_KEY } from "@autopilot/core/screens";
import { HttpError } from "@autopilot/connectors/http";
import { isDownloadUrl } from "../control";
import { PieceChanged, defaultDownload, fetchPieces, saveBody, sha256Of, uploadTo, type Download, type Upload } from "../security/data-files";
import type { ImagesSupport } from "../security/images/read";
import { defaultRegistryFetch, type RegistryFetch } from "../security/images/registry";
import { afterCut, byPressing, lookedBy, matchInventory, scanTree, type TreeScanned } from "../security/scan-tree";
import { layOut } from "../security/scanner";
import type { TaskContext } from "./index";
import { checkpoint, describe, git } from "./kit";

/**
 * A security scan of one repository at one commit. What is said to the control function in each
 * call is in packages/core/src/security/tasks.ts.
 *
 * 1. The first event has SCAN_TITLE, and the second, once the input is read (ScanInput),
 *    scanTitle(repo): the Runners screen names the task from them.
 * 2. The folders are laid out (layOut in security/scanner.ts). The runner fetches the one
 *    commit into `tree` with the token that reads that one repository, as a draft and an
 *    explanation do (kit.ts): no hooks, no remote left behind. The token never reaches a scanner.
 * 3. The runner downloads the data's pieces into `data`, each checked against the size and the
 *    SHA-256 its manifest gives. The input is asked for again right before, for the newest data.
 * 4. scanTree (security/scan-tree.ts) runs the scanners as their own user and matches the packages.
 * 5. The report (ScanReport) and the inventory are uploaded: control.uploadFor gives an address
 *    for exactly that many bytes. The result (ScanResult) says what was uploaded, each with its
 *    size and its SHA-256, and a few words for the screen.
 *
 * A scan that fails says so in its result, with nothing uploaded: nothing is merged then, and
 * nothing that was open is closed.
 *
 * A result answered with 409 and SCAN_MATCH_AGAIN means the data was gathered again while the
 * scan ran: the input is asked for again, the pieces that changed are downloaded, the packages
 * are matched again (the scanners are not run again), and the result is handed in again.
 *
 * Only the pieces for the ecosystems the tree uses are downloaded (step 3 waits until the
 * packages are listed): OSV's archive of an ecosystem the repository does not use is not needed.
 */

export interface ScanOptions {
  /** Tests only: accept a clone address that is not the repository's on GitHub. */
  allowLocalRemote?: boolean;
  download?: Download;
  upload?: Upload;
  /** How the runner asks registries for the base images. */
  registryFetch?: RegistryFetch;
}

/** A scan has this long at most, whatever the task's own limit. */
const SCAN_MS = 30 * 60_000;
/** Time kept back at the end for the uploads and the result. */
const HAND_IN_MS = 2 * 60_000;
/** How many times the data may change under one scan before it gives up. */
const MATCH_TRIES = 3;

const SALT = /^[0-9a-f]{16,256}$/;

/** A scan's input, checked: what steers git and the scanners is never taken as it is. A sentence when it is none. */
export function readScanInput(value: unknown, allowLocalRemote = false): ScanInput | string {
  if (!isRecord(value) || value.kind !== "scan") return "it is not a scan";
  const { repo, repoId, commit, cloneUrl, github, sources, data, salt } = value;
  if (typeof repo !== "string" || !SCAN_REPO.test(repo) || repo.split("/").some((part) => part.startsWith("."))) return "it names no repository";
  if (typeof repoId !== "number" || !Number.isSafeInteger(repoId) || repoId <= 0) return "it has no repository number";
  if (typeof commit !== "string" || !SCAN_COMMIT.test(commit)) return "it names no commit";
  if (typeof cloneUrl !== "string" || (cloneUrl !== `https://github.com/${repo}.git` && !allowLocalRemote)) return "its clone address is not the repository's on GitHub";
  if (!isRecord(github) || typeof github.token !== "string" || !github.token) return "it has no GitHub token";
  if (!Array.isArray(sources)) return "it does not say which sources are on";
  if (typeof salt !== "string" || !SALT.test(salt)) return "it has no salt";
  let forWorker: DataForWorker | null = null;
  if (data !== null && data !== undefined) {
    if (!isRecord(data) || !isRecord(data.urls)) return "its data cannot be read";
    const manifest = readDataManifest(data.manifest);
    if (typeof manifest === "string") return `its data cannot be read: ${manifest}`;
    const urls: Record<string, string> = {};
    for (const [name, url] of Object.entries(data.urls)) if (typeof url === "string" && isDownloadUrl(url)) urls[name] = url;
    forWorker = { manifest, urls };
  }
  return {
    kind: "scan",
    repo,
    repoId,
    commit,
    cloneUrl,
    github: { token: github.token, expiresAt: String(github.expiresAt ?? "") },
    sources: sources.filter((key): key is string => typeof key === "string" && SOURCE_KEY.test(key)),
    data: forWorker,
    salt,
  };
}

/** The pieces a match needs for these ecosystems: each one's OSV archive, and the CVE index. */
export function piecesFor(data: DataForWorker, ecosystems: readonly string[]): string[] {
  const names = new Set<string>();
  for (const ecosystem of ecosystems) {
    const base = ecosystem.toLowerCase();
    const piece = data.manifest.pieces.find((one) => one.ecosystem?.toLowerCase() === base) ?? data.manifest.pieces.find((one) => one.name === osvPieceName(base));
    if (piece) names.add(piece.name);
  }
  if (data.manifest.pieces.some((one) => one.name === CVE_INDEX)) names.add(CVE_INDEX);
  return [...names];
}

/**
 * A report that fits what may be uploaded: past it, the least pressing findings are left out,
 * and counted. What the cut adds (each scanner it was cut from ends partial, with a line on it)
 * is measured with the rest: while the result is over, one more finding is left out. A report
 * that is over with no findings at all is handed in as it is, and refused.
 */
export function reportBytes(report: ScanReport, max = MAX_REPORT_BYTES): Buffer {
  const whole = Buffer.from(JSON.stringify(report));
  if (whole.length <= max) return whole;
  const sorted = [...report.findings].sort(byPressing);
  const sizes = sorted.map((finding) => Buffer.byteLength(JSON.stringify(finding)) + 1);
  const room = max - Buffer.byteLength(JSON.stringify({ ...report, findings: [] })) - 64;
  let kept = 0;
  let used = 0;
  while (kept < sorted.length && used + sizes[kept]! <= room) used += sizes[kept++]!;
  const cutTo = (count: number): Buffer => {
    const findings = sorted.slice(0, count);
    const ended = afterCut(report.scanners, report.findings, findings);
    // What it looked for only narrows: a kind whose findings were cut is no longer said.
    const looked = report.looked.filter((kind) => ended.looked.includes(kind));
    const cut: ScanReport = { ...report, scanners: ended.scanners, looked, findings, leftOut: report.leftOut + sorted.length - count };
    return Buffer.from(JSON.stringify(cut));
  };
  let bytes = cutTo(kept);
  while (bytes.length > max && kept > 0) bytes = cutTo(--kept);
  return bytes;
}

/** A few words on what a scan found, and what did not end well. */
export function scanSummary(scanned: Pick<TreeScanned, "findings" | "scanners" | "leftOut" | "notCutOff">): string {
  const counts = new Map<string, number>();
  for (const finding of scanned.findings) counts.set(finding.severity, (counts.get(finding.severity) ?? 0) + 1);
  const total = scanned.findings.length + scanned.leftOut;
  const parts = ["critical", "high", "medium", "low", "info"].filter((one) => counts.has(one)).map((one) => `${counts.get(one)} ${one}`);
  const found = total === 0 ? "Nothing found." : `${total} finding${total === 1 ? "" : "s"}: ${parts.join(", ")}${scanned.leftOut > 0 ? `, ${scanned.leftOut} left out` : ""}.`;
  const failed = scanned.scanners.filter((one) => !one.ok).map((one) => `${one.key}: ${one.note || "did not end well"}`);
  // Last, so the counts and what did not end well are never cut for it.
  return [found, ...(failed.length > 0 ? [`Not complete: ${failed.join("; ")}`] : []), ...(scanned.notCutOff ? [scanned.notCutOff] : [])].join(" ").slice(0, 600);
}

const isMatchAgain = (error: unknown): boolean => error instanceof HttpError && error.status === 409 && error.bodySnippet.includes(SCAN_MATCH_AGAIN);

export async function runScan(ctx: TaskContext, options: ScanOptions = {}): Promise<number> {
  ctx.events.emit({ kind: "run", title: SCAN_TITLE, doing: "Starting the scan" });
  let repo = "";
  try {
    const done = await scan(ctx, options, (name) => {
      repo = name;
    });
    ctx.log.step(`Scanned ${repo}: ${done}`);
    ctx.events.emit({ kind: "end", title: `Scanned ${repo}`, note: done, status: "done", doing: "", repo });
    return 0;
  } catch (error) {
    const summary = `The scan failed: ${describe(error, ctx)}`;
    ctx.log.step(summary);
    ctx.events.emit({ kind: "end", title: "The scan failed", note: summary, status: "failed", bad: true, doing: "", ...(repo ? { repo } : {}) });
    const result: ScanResult = { status: "failed", summary: summary.slice(0, 600), report: null, inventory: null };
    await ctx.control.result(result).catch(() => undefined);
    return 1;
  }
}

async function scan(ctx: TaskContext, options: ScanOptions, named: (repo: string) => void): Promise<string> {
  const startedAt = ctx.now();
  const read = readScanInput(await ctx.control.input(), options.allowLocalRemote);
  if (typeof read === "string") throw new Error(`The control function sent an unusable scan: ${read}.`);
  let input = read;
  ctx.log.addSecret(input.github.token);
  named(input.repo);
  ctx.events.emit({ kind: "run", title: scanTitle(input.repo), doing: `Fetching ${input.repo}`, repo: input.repo });
  const until = Math.min(ctx.deadlineAt, startedAt + SCAN_MS) - HAND_IN_MS;
  const uploadFor = ctx.control.uploadFor;
  if (!uploadFor) throw new Error("This worker has no way to upload a scan's report.");

  const root = path.join(ctx.workDir, "scan");
  // The work folder is made closed (main.ts): the scanners' user must pass through it to its
  // own folders, as a coding run's agent does (runner.ts). layOut checks the whole way up.
  await chmod(ctx.workDir, 0o755);
  await mkdir(root, { mode: 0o700 });
  const folders = await layOut(ctx, root);
  try {
    // The one commit, fetched by the runner: the token is in git's environment only, and the
    // tree keeps no link to the copy's history, so a scanner sees files and nothing else.
    checkpoint(ctx, `fetching ${input.repo}`);
    const gitDir = path.join(root, "git");
    await git(ctx, undefined, ["init", "--quiet", `--separate-git-dir=${gitDir}`, folders.tree], { what: "Preparing the copy" });
    await git(ctx, folders.tree, ["fetch", "--quiet", "--no-tags", "--depth", "1", "--", input.cloneUrl, input.commit], {
      what: `Fetching ${input.commit.slice(0, 7)}`,
      token: input.github.token,
      timeoutMs: 5 * 60_000,
    });
    await git(ctx, folders.tree, ["checkout", "--quiet", "--detach", input.commit], { what: `Checking out ${input.commit.slice(0, 7)}` });
    await rm(path.join(folders.tree, ".git"), { force: true });

    const timeoutMs = 5 * 60_000;
    // Asks for the input again, for the newest data, and downloads what the ecosystems need.
    const freshData = async (ecosystems: readonly string[]): Promise<string | null> => {
      for (let attempt = 0; ; attempt++) {
        const again = readScanInput(await ctx.control.input(), options.allowLocalRemote);
        if (typeof again !== "string" && again.repo === input.repo && again.commit === input.commit) input = { ...again, github: input.github };
        if (!input.data) return null;
        try {
          await fetchPieces(folders.data, input.data, piecesFor(input.data, ecosystems), { download: options.download, timeoutMs });
          return input.data.manifest.version;
        } catch (error) {
          if (!(error instanceof PieceChanged) || attempt >= 2) throw error;
        }
      }
    };

    // The base images: their registries, Trivy's data as the gathering kept it, and the lists kept before.
    const images: ImagesSupport = {
      fetch: options.registryFetch ?? defaultRegistryFetch,
      trivyDb: async () => {
        // The data this scan began with: asking again here could change the version the packages were matched against.
        const data = input.data;
        if (!data?.manifest.pieces.some((piece) => piece.name === TRIVY_DB_PIECE)) return null;
        const names = data.manifest.pieces.some((piece) => piece.name === CVE_INDEX) ? [TRIVY_DB_PIECE, CVE_INDEX] : [TRIVY_DB_PIECE];
        await fetchPieces(folders.data, data, names, { download: options.download, timeoutMs });
        return path.join(folders.data, TRIVY_DB_PIECE);
      },
      kept: async (digests) => (ctx.control.say ? readImagesAnswer(await ctx.control.say({ what: "images", digests })) : { kept: {} }).kept,
      fetchKept: async (url, file, bytes) => {
        if (!isDownloadUrl(url)) return false;
        const answer = await (options.download ?? defaultDownload)(url, { signal: AbortSignal.timeout(timeoutMs) });
        if (!answer.ok || !answer.body) return false;
        await mkdir(path.dirname(file), { recursive: true, mode: 0o755 });
        const got = await saveBody(answer.body, file, bytes);
        return got.bytes === bytes;
      },
      keep: async (digest, bytes) => {
        const signed = await uploadFor({ what: "image", digest, bytes: bytes.length });
        if (signed) await uploadTo(signed, bytes, { upload: options.upload, timeoutMs });
      },
    };

    checkpoint(ctx, "running the scanners");
    ctx.events.emit({ kind: "run", title: "Running the scanners", doing: "Running the scanners", repo: input.repo });
    const scanned = await scanTree(ctx, folders, {
      repo: input.repo,
      commit: input.commit,
      sources: input.sources,
      data: input.data?.manifest.version ?? null,
      ready: freshData,
      images,
      salt: input.salt,
      until,
    });

    ctx.events.emit({ kind: "run", title: "Handing in the report", doing: "Uploading the report", repo: input.repo });
    const inventory = scanned.inventory ? await upload(ctx, uploadFor, "inventory", inventoryBytes(scanned.inventory), options) : null;
    let current = scanned;
    for (let attempt = 1; ; attempt++) {
      const report: ScanReport = {
        v: 1,
        repo: input.repo,
        commit: input.commit,
        startedAt: new Date(startedAt).toISOString(),
        endedAt: new Date(ctx.now()).toISOString(),
        data: current.data,
        scanners: current.scanners,
        looked: current.looked,
        findings: current.findings,
        leftOut: current.leftOut,
        ...(current.images ? { images: current.images } : {}),
        ...(current.unlisted && current.unlisted.length > 0 ? { unlisted: current.unlisted } : {}),
      };
      const uploaded = await upload(ctx, uploadFor, "report", reportBytes(report), options);
      const summary = scanSummary(current);
      try {
        await ctx.control.result({ status: "done", summary, report: uploaded, inventory } satisfies ScanResult);
        return summary;
      } catch (error) {
        if (!isMatchAgain(error)) throw error;
        // Told to match again and cannot: said plainly, not as the control function's answer.
        if (!scanned.inventory) throw new Error(NO_MATCH_AGAIN);
        if (attempt >= MATCH_TRIES) throw new Error(MATCHED_TOO_OFTEN);
      }
      // The data was gathered again while this scan ran: match the same packages against it.
      ctx.log.step("The vulnerability data changed while the scan ran: matching again");
      ctx.events.emit({ kind: "run", title: "Matching against the new data", doing: "Matching again", repo: input.repo });
      const version = await freshData(ecosystemsOfInventory(scanned.inventory));
      const again = await matchInventory(folders.data, version, scanned.inventory);
      current = withMatches(current, again.run, again.findings, again.data);
    }
  } finally {
    // The scanners' folder holds what they wrote; nothing of it outlives the scan.
    await rm(folders.out, { recursive: true, force: true }).catch(() => undefined);
  }
}

/** Said when the data changed under the scan and its packages could not be matched again. */
export const NO_MATCH_AGAIN =
  "The vulnerability data was gathered again while the scan ran, and its packages could not be listed, so they could not be matched against the new data.";
export const MATCHED_TOO_OFTEN = `The vulnerability data was gathered again ${MATCH_TRIES} times while the scan ran: try the scan again.`;

const ecosystemsOfInventory = (inventory: Inventory): string[] => [...new Set(inventory.packages.map((pack) => pack.ecosystem.split(":")[0]!))];

/**
 * The scan, with OSV's part matched again against the new data. The base images are not matched
 * again (that would unpack the new Trivy database and match every list a second time, in a scan
 * already late): what they found is handed in, but they no longer speak for the scan, so nothing
 * they found before is closed on a match against older data. The next scan matches them against
 * the new.
 */
export function withMatches(scanned: TreeScanned, run: TreeScanned["scanners"][number], matched: ReportedFinding[], data: string | null): TreeScanned {
  const findings = [...scanned.findings.filter((finding) => finding.source.key !== OSV), ...matched];
  const scanners = [
    ...scanned.scanners
      .filter((one) => one.key !== OSV)
      .map((one) => (one.key === BASE_IMAGES && one.ok ? { ...one, ok: false, partial: true, note: IMAGES_ON_OLDER_DATA } : one)),
    run,
  ];
  return { ...scanned, scanners, findings, data, looked: lookedBy(scanners) };
}

/** Said of the base images when the data was gathered again while the scan ran. */
export const IMAGES_ON_OLDER_DATA =
  "Matched against the vulnerability data from before it was gathered again while the scan ran; the next scan matches them against the new.";

/** An inventory that fits what may be uploaded. One that does not is not kept: Null. */
function inventoryBytes(inventory: Inventory): Buffer | null {
  const bytes = Buffer.from(JSON.stringify(inventory));
  return bytes.length <= MAX_INVENTORY_BYTES ? bytes : null;
}

async function upload(
  ctx: TaskContext,
  uploadFor: NonNullable<TaskContext["control"]["uploadFor"]>,
  what: "report" | "inventory",
  bytes: Buffer | null,
  options: ScanOptions,
): Promise<Uploaded | null> {
  if (bytes === null) return null;
  const signed = await uploadFor({ what, bytes: bytes.length });
  if (!signed) throw new Error(`The control function gave no address to upload the ${what} to.`);
  await uploadTo(signed, bytes, { upload: options.upload, timeoutMs: Math.max(10_000, Math.min(5 * 60_000, ctx.deadlineAt - ctx.now())) });
  return { bytes: bytes.length, sha256: sha256Of(bytes) };
}
