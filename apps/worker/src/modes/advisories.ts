import { mkdir, readFile } from "node:fs/promises";
import path from "node:path";
import { isRecord } from "@autopilot/core";
import {
  ADVISORIES_TITLE,
  CVE_INDEX,
  DATA_SOURCES,
  MAX_PIECE_BYTES,
  MAX_REPORT_BYTES,
  TRIVY_DB_PIECE,
  dataVersion,
  osvPieceName,
  readDataManifest,
  readInventory,
  type AdvisoriesInput,
  type AdvisoriesResult,
  type CveRecord,
  type DataForWorker,
  type DataManifest,
  type DataPiece,
  type DataSourceName,
  type DataSourceState,
  type InventoryForWorker,
  type Rematch,
} from "@autopilot/core/security";
import { isDownloadUrl } from "../control";
import { fetchPieces, hashFile, saveBody, sha256Of, uploadTo, type Download, type Upload } from "../security/data-files";
import {
  EPSS_URL,
  KEV_URL,
  NVD_FEED,
  NVD_FIRST_YEAR,
  OSV_BUCKET,
  NotPublished,
  OSV_ECOSYSTEMS,
  downloadTo,
  publicDownload,
  readEpss,
  readIndex,
  readKev,
  readNvdFeed,
  writeIndex,
} from "../security/gather";
import { OsvMatcher } from "../security/osv";
import { defaultRegistryFetch, type RegistryFetch } from "../security/images/registry";
import { downloadTrivyDb } from "../security/images/trivy-db";
import { capFindings } from "../security/scan-tree";
import { countZipFiles } from "../security/zip";
import type { TaskContext } from "./index";
import { describe } from "./kit";

/**
 * The gathering of the vulnerability data, and the matching of every kept inventory against
 * it. The data's design is in
 * packages/core/src/security/data.ts, and what is said in each call in tasks.ts.
 *
 * 1. The first event has ADVISORIES_TITLE: the Runners screen names the task from it.
 * 2. /runs/input (AdvisoriesInput): the data sources that are on, and the data as it stands.
 * 3. Each source is fetched from its publisher's own address, and from nowhere else: OSV's
 *    export of each ecosystem, NVD's records for scores, CISA's list of what is exploited, and
 *    EPSS. A source that cannot be fetched keeps its piece from before and says so in the
 *    manifest: one publisher that is down does not empty the data.
 * 4. Each piece that changed is uploaded to its own key (control.uploadFor), and the manifest is
 *    handed in (control.say, "data"). From then on every scan matches against it.
 * 5. /runs/input again, for the inventories as they are by then. Each is matched, its matches
 *    are uploaded and handed in (control.say, "matches"), one repository a call.
 * 6. /runs/result (AdvisoriesResult).
 *
 * It runs no scanner and reads no repository: what it downloads is public, and what it uploads
 * is checked by the control function before anything is kept.
 *
 * NVD, CISA's list and EPSS are one piece, the CVE index: a source of the three that is off or
 * cannot be fetched gives the new index what the last one held of it.
 */

export interface AdvisoriesOptions {
  /** Downloads from the publishers. */
  publicDownload?: Download;
  /** Downloads of the data as kept, and of the inventories, from signed addresses. */
  download?: Download;
  upload?: Upload;
  /** The years of NVD's feeds to read. All of them, from 2002 to this year, by default. */
  nvdYears?: readonly number[];
  /** How Trivy's database is asked of its registries. */
  registryFetch?: RegistryFetch;
}

const DOWNLOAD_MS = 20 * 60_000;
const UPLOAD_MS = 20 * 60_000;

export function readAdvisoriesInput(value: unknown): AdvisoriesInput | string {
  if (!isRecord(value) || value.kind !== "advisories") return "it is not a gathering of the data";
  if (!Array.isArray(value.sources)) return "it does not say which sources are on";
  let data: DataForWorker | null = null;
  if (value.data !== null && value.data !== undefined) {
    if (!isRecord(value.data) || !isRecord(value.data.urls)) return "its data cannot be read";
    const manifest = readDataManifest(value.data.manifest);
    if (typeof manifest === "string") return `its data cannot be read: ${manifest}`;
    const urls: Record<string, string> = {};
    for (const [name, url] of Object.entries(value.data.urls)) if (typeof url === "string" && isDownloadUrl(url)) urls[name] = url;
    data = { manifest, urls };
  }
  const inventories: InventoryForWorker[] = [];
  for (const one of Array.isArray(value.inventories) ? value.inventories : []) {
    if (
      !isRecord(one) ||
      typeof one.repoId !== "number" ||
      !Number.isSafeInteger(one.repoId) ||
      one.repoId <= 0 ||
      typeof one.repo !== "string" ||
      typeof one.commit !== "string" ||
      typeof one.url !== "string" ||
      !isDownloadUrl(one.url) ||
      typeof one.bytes !== "number"
    ) {
      continue;
    }
    inventories.push({ repoId: one.repoId, repo: one.repo, commit: one.commit, url: one.url, bytes: one.bytes });
  }
  return { kind: "advisories", sources: value.sources.filter((key): key is string => typeof key === "string"), data, inventories };
}

interface Gathered {
  manifest: DataManifest;
  /** Every piece of the manifest is in the work folder: what was gathered, and what was downloaded as kept. */
  dir: string;
}

export async function runAdvisories(ctx: TaskContext, options: AdvisoriesOptions = {}): Promise<number> {
  ctx.events.emit({ kind: "run", title: ADVISORIES_TITLE, doing: "Starting" });
  let summary: string;
  try {
    summary = await gatherAndMatch(ctx, options);
  } catch (error) {
    summary = `The gathering of the vulnerability data failed: ${describe(error, ctx)}`;
    ctx.log.step(summary);
    ctx.events.emit({ kind: "end", title: "The gathering failed", note: summary, status: "failed", bad: true, doing: "" });
    await ctx.control.result({ status: "failed", summary: summary.slice(0, 600) } satisfies AdvisoriesResult).catch(() => undefined);
    return 1;
  }
  ctx.log.step(summary);
  ctx.events.emit({ kind: "end", title: "The vulnerability data is gathered", note: summary, status: "done", doing: "" });
  await ctx.control.result({ status: "done", summary: summary.slice(0, 600) } satisfies AdvisoriesResult);
  return 0;
}

async function gatherAndMatch(ctx: TaskContext, options: AdvisoriesOptions): Promise<string> {
  const { uploadFor, say } = ctx.control;
  if (!uploadFor || !say) throw new Error("This worker has no way to hand in the data.");
  const read = readAdvisoriesInput(await ctx.control.input());
  if (typeof read === "string") throw new Error(`The control function sent an unusable gathering: ${read}.`);
  const runId = ctx.runId ?? "";
  if (!/^[0-9a-f]{12}$/.test(runId)) throw new Error("The task does not know its own run id.");

  const dir = path.join(ctx.workDir, "data");
  await mkdir(dir, { recursive: true, mode: 0o700 });
  const gathered = await gather(ctx, read, dir, runId, options);

  ctx.events.emit({ kind: "run", title: "Handing in the data", doing: "Handing in the data" });
  await say({ what: "data", data: gathered.manifest });
  const sources = gathered.manifest.sources.map((one) => `${one.name} ${one.ok ? "gathered" : "kept from before"}`).join(", ");

  // The inventories as they are now: a scan may have kept a newer one meanwhile.
  const again = readAdvisoriesInput(await ctx.control.input());
  const inventories = typeof again === "string" ? read.inventories : again.inventories;
  const matched = await matchAll(ctx, gathered, inventories, options);
  return `Data ${gathered.manifest.version}: ${sources}. ${matched}`.slice(0, 600);
}

/** The pieces kept from before, by name. */
const keptPiece = (data: DataForWorker | null, name: string): DataPiece | undefined => data?.manifest.pieces.find((one) => one.name === name);
const keptSource = (data: DataForWorker | null, name: DataSourceName): DataSourceState | undefined => data?.manifest.sources.find((one) => one.name === name);

async function gather(ctx: TaskContext, input: AdvisoriesInput, dir: string, runId: string, options: AdvisoriesOptions): Promise<Gathered> {
  const fetchPublic = options.publicDownload ?? publicDownload;
  const now = ctx.now();
  const on = new Set(input.sources);
  const states: DataSourceState[] = [];
  const pieces: DataPiece[] = [];
  const uploadFor = ctx.control.uploadFor!;

  /** Uploads a piece made here, unless it is the one kept already. */
  const keep = async (name: string, ecosystem: string | null, file: string): Promise<void> => {
    const { bytes, sha256 } = await hashFile(file);
    const before = keptPiece(input.data, name);
    if (before && before.sha256 === sha256 && before.bytes === bytes) {
      pieces.push(before);
      return;
    }
    if (bytes === 0 || bytes > MAX_PIECE_BYTES) throw new Error(`${name} is not a size a piece may be.`);
    const signed = await uploadFor({ what: "piece", name, bytes });
    if (!signed) throw new Error(`The control function gave no address to upload ${name} to.`);
    await uploadTo(signed, { file }, { upload: options.upload, timeoutMs: UPLOAD_MS });
    pieces.push({ name, ecosystem, bytes, sha256, at: new Date(ctx.now()).toISOString() });
  };

  // OSV, one archive an ecosystem.
  ctx.events.emit({ kind: "run", title: "Gathering OSV's records", doing: "Downloading OSV" });
  if (on.has("osv")) {
    const failed: string[] = [];
    const unpublished: string[] = [];
    let records = 0;
    for (const ecosystem of OSV_ECOSYSTEMS) {
      const name = osvPieceName(ecosystem);
      const file = path.join(dir, name);
      try {
        await mkdir(path.dirname(file), { recursive: true });
        await downloadTo(fetchPublic, `${OSV_BUCKET}/${encodeURIComponent(ecosystem)}/all.zip`, file, DOWNLOAD_MS);
        records += await countZipFiles(file);
        await keep(name, ecosystem, file);
      } catch (error) {
        // An ecosystem OSV publishes no archive for is no failure of the gathering: it is said, and the source stays ok.
        if (error instanceof NotPublished) unpublished.push(ecosystem);
        else failed.push(ecosystem);
        ctx.log.step(`OSV's ${ecosystem} could not be gathered: ${describe(error, ctx)}`);
        const before = keptPiece(input.data, name);
        if (before) pieces.push(before);
      }
    }
    states.push({
      name: "osv",
      ok: failed.length === 0,
      at: new Date(now).toISOString(),
      records,
      note: [
        failed.length > 0 ? `Not gathered, kept from before: ${failed.join(", ")}.` : "",
        unpublished.length > 0 ? `OSV does not publish ${unpublished.join(", ")}.` : "",
      ].filter(Boolean).join(" "),
    });
  } else {
    for (const piece of input.data?.manifest.pieces ?? []) if (piece.name.startsWith("osv/")) pieces.push(piece);
    states.push(offState(input.data, "osv"));
  }

  // The CVE index: NVD, CISA's list and EPSS, each from its publisher, else as the last index had it.
  ctx.events.emit({ kind: "run", title: "Gathering NVD, CISA KEV and EPSS", doing: "Downloading NVD, KEV and EPSS" });
  const index = new Map<string, CveRecord>();
  const blank = (id: string): CveRecord => ({ id, cvss: [], cwes: [], exploited: null, epss: null, published: null, modified: null });
  const at = (id: string): CveRecord => {
    let record = index.get(id);
    if (!record) {
      record = blank(id);
      index.set(id, record);
    }
    return record;
  };
  let previous: Map<string, CveRecord> | null = null;
  const fromBefore = async (): Promise<Map<string, CveRecord>> => {
    if (previous) return previous;
    previous = new Map();
    if (keptPiece(input.data, CVE_INDEX) && input.data) {
      try {
        await fetchPieces(path.join(dir, "before"), input.data, [CVE_INDEX], { download: options.download, timeoutMs: DOWNLOAD_MS });
        previous = await readIndex(path.join(dir, "before", CVE_INDEX));
      } catch (error) {
        ctx.log.step(`The last CVE index could not be read: ${describe(error, ctx)}`);
      }
    }
    return previous;
  };

  // NVD.
  let nvd: DataSourceState;
  const years = options.nvdYears ?? Array.from({ length: new Date(now).getUTCFullYear() - NVD_FIRST_YEAR + 1 }, (_, i) => NVD_FIRST_YEAR + i);
  if (on.has("nvd")) {
    let records = 0;
    const failed: number[] = [];
    for (const year of years) {
      const file = path.join(dir, "nvd", `${year}.json.gz`);
      try {
        await mkdir(path.dirname(file), { recursive: true });
        await downloadTo(fetchPublic, NVD_FEED(year), file, DOWNLOAD_MS);
        records += await readNvdFeed(file, (record) => Object.assign(at(record.id), record));
      } catch (error) {
        failed.push(year);
        ctx.log.step(`NVD's feed for ${year} could not be gathered: ${describe(error, ctx)}`);
      }
    }
    nvd = { name: "nvd", ok: failed.length === 0, at: new Date(now).toISOString(), records, note: failed.length > 0 ? `Not gathered: ${failed.join(", ")}.` : "" };
    if (failed.length > 0) {
      // A year that could not be had keeps the scores the last index had for its CVEs.
      for (const [id, record] of await fromBefore()) {
        if (!failed.some((year) => id.startsWith(`CVE-${year}-`))) continue;
        Object.assign(at(id), { cvss: record.cvss, cwes: record.cwes, published: record.published, modified: record.modified });
      }
    }
  } else {
    nvd = offState(input.data, "nvd");
    for (const [id, record] of await fromBefore()) Object.assign(at(id), { cvss: record.cvss, cwes: record.cwes, published: record.published, modified: record.modified });
  }
  states.push(nvd);

  // CISA's list.
  let kev: DataSourceState;
  const kevList = on.has("cisa-kev")
    ? await (async () => {
        try {
          const file = path.join(dir, "kev.json");
          await downloadTo(fetchPublic, KEV_URL, file, DOWNLOAD_MS);
          return readKev(JSON.parse(await readFile(file, "utf8")));
        } catch (error) {
          ctx.log.step(`CISA's list could not be gathered: ${describe(error, ctx)}`);
          return null;
        }
      })()
    : null;
  if (kevList) {
    for (const [id, exploited] of kevList) at(id).exploited = exploited;
    kev = { name: "cisa-kev", ok: true, at: new Date(now).toISOString(), records: kevList.size, note: "" };
  } else {
    for (const [id, record] of await fromBefore()) if (record.exploited) at(id).exploited = record.exploited;
    kev = on.has("cisa-kev") ? failedState(input.data, "cisa-kev") : offState(input.data, "cisa-kev");
  }
  states.push(kev);

  // EPSS.
  let epss: DataSourceState;
  const epssRead = on.has("epss")
    ? await (async () => {
        try {
          const file = path.join(dir, "epss.csv.gz");
          await downloadTo(fetchPublic, EPSS_URL, file, DOWNLOAD_MS);
          return await readEpss(file);
        } catch (error) {
          ctx.log.step(`EPSS could not be gathered: ${describe(error, ctx)}`);
          return null;
        }
      })()
    : null;
  if (epssRead && epssRead.scores.size > 0) {
    for (const [id, score] of epssRead.scores) at(id).epss = score;
    epss = { name: "epss", ok: true, at: epssRead.at, records: epssRead.scores.size, note: "" };
  } else {
    for (const [id, record] of await fromBefore()) if (record.epss) at(id).epss = record.epss;
    epss = on.has("epss") ? failedState(input.data, "epss") : offState(input.data, "epss");
  }
  states.push(epss);

  // Trivy's database for the base images: one tar.gz, kept as it is published.
  if (on.has("trivy-db")) {
    ctx.events.emit({ kind: "run", title: "Gathering Trivy's database", doing: "Downloading Trivy's database" });
    const file = path.join(dir, TRIVY_DB_PIECE);
    try {
      await mkdir(path.dirname(file), { recursive: true });
      const { from } = await downloadTrivyDb(options.registryFetch ?? defaultRegistryFetch, file, DOWNLOAD_MS);
      await keep(TRIVY_DB_PIECE, null, file);
      states.push({ name: "trivy-db", ok: true, at: new Date(now).toISOString(), records: 1, note: `From ${from}.` });
    } catch (error) {
      ctx.log.step(`Trivy's database could not be gathered: ${describe(error, ctx)}`);
      const before = keptPiece(input.data, TRIVY_DB_PIECE);
      if (before) pieces.push(before);
      states.push(failedState(input.data, "trivy-db"));
    }
  } else {
    const before = keptPiece(input.data, TRIVY_DB_PIECE);
    if (before) pieces.push(before);
    states.push(offState(input.data, "trivy-db"));
  }

  if (index.size > 0) {
    const file = path.join(dir, CVE_INDEX);
    await writeIndex(index, file);
    await keep(CVE_INDEX, null, file);
  } else {
    const before = keptPiece(input.data, CVE_INDEX);
    if (before) pieces.push(before);
  }

  const manifest: DataManifest = {
    v: 1,
    version: dataVersion(now),
    builtAt: new Date(now).toISOString(),
    runId,
    sources: DATA_SOURCES.map((name) => states.find((one) => one.name === name)!),
    pieces,
  };
  return { manifest, dir };
}

function offState(data: DataForWorker | null, name: DataSourceName): DataSourceState {
  const before = keptSource(data, name);
  return { name, ok: false, at: before?.at ?? null, records: before?.records ?? 0, note: "Switched off in Settings: kept from before." };
}

function failedState(data: DataForWorker | null, name: DataSourceName): DataSourceState {
  const before = keptSource(data, name);
  return { name, ok: false, at: before?.at ?? null, records: before?.records ?? 0, note: "It could not be fetched: kept from before." };
}

/** Matches every inventory against the data, and hands in each repository's matches. */
async function matchAll(ctx: TaskContext, gathered: Gathered, inventories: readonly InventoryForWorker[], options: AdvisoriesOptions): Promise<string> {
  if (inventories.length === 0) return "No repository to match.";
  ctx.events.emit({ kind: "run", title: `Matching ${inventories.length} repositor${inventories.length === 1 ? "y" : "ies"}`, doing: "Matching the packages" });
  const download = options.download;
  const read: { from: InventoryForWorker; inventory: NonNullable<ReturnType<typeof inventoryOf>> }[] = [];
  let failed = 0;
  for (const from of inventories) {
    try {
      const file = path.join(gathered.dir, "inventories", `${from.repoId}.json`);
      const answer = await (download ?? ((url, init) => fetch(url, { signal: init.signal, redirect: "error" })))(from.url, { signal: AbortSignal.timeout(DOWNLOAD_MS) });
      if (!answer.ok || !answer.body) throw new Error(`answered ${answer.status}`);
      const got = await saveBody(answer.body, file, Math.max(1, from.bytes));
      if (got.bytes !== from.bytes) throw new Error("it is not the size it was kept at");
      const inventory = inventoryOf(JSON.parse(await readFile(file, "utf8")));
      if (inventory === null || inventory.commit !== from.commit) throw new Error("it cannot be read");
      read.push({ from, inventory });
    } catch (error) {
      failed += 1;
      ctx.log.step(`The inventory of ${from.repo} could not be read: ${describe(error, ctx)}`);
    }
  }

  // Every piece the data names must be here to match against: what was kept from before is downloaded.
  const ecosystems = new Set(read.flatMap(({ inventory }) => inventory.packages.map((pack) => pack.ecosystem.split(":")[0]!.toLowerCase())));
  const needed = gathered.manifest.pieces
    .filter((piece) => piece.ecosystem === null || ecosystems.has(piece.ecosystem.toLowerCase()))
    .map((piece) => piece.name);
  const matcher = new OsvMatcher(gathered.dir, gathered.manifest);
  try {
    // The urls of the data as kept: a piece not gathered in this task is downloaded from them.
    const again = readAdvisoriesInput(await ctx.control.input());
    const urls = typeof again === "string" || !again.data ? {} : again.data.urls;
    await fetchPieces(gathered.dir, { manifest: gathered.manifest, urls }, needed, { download, timeoutMs: DOWNLOAD_MS });
  } catch (error) {
    ctx.log.step(`Some of the data could not be had for the match: ${describe(error, ctx)}`);
  }
  await matcher.prepare(read.flatMap(({ inventory }) => inventory.packages));

  let handed = 0;
  for (const { from, inventory } of read) {
    try {
      const matched = matcher.match(inventory.packages);
      const capped = capFindings(matched.findings);
      let rematch: Rematch = {
        v: 1,
        data: gathered.manifest.version,
        at: new Date(ctx.now()).toISOString(),
        repoId: from.repoId,
        repo: from.repo,
        commit: from.commit,
        ok: matched.ok,
        note: matched.note,
        findings: capped.findings,
        leftOut: capped.leftOut,
      };
      let bytes = Buffer.from(JSON.stringify(rematch));
      while (bytes.length > MAX_REPORT_BYTES && rematch.findings.length > 0) {
        const keep = Math.floor(rematch.findings.length * 0.8);
        rematch = { ...rematch, findings: rematch.findings.slice(0, keep), leftOut: rematch.leftOut + rematch.findings.length - keep };
        bytes = Buffer.from(JSON.stringify(rematch));
      }
      const signed = await ctx.control.uploadFor!({ what: "matches", repoId: from.repoId, bytes: bytes.length });
      if (!signed) throw new Error("no address to upload them to");
      await uploadTo(signed, bytes, { upload: options.upload, timeoutMs: UPLOAD_MS });
      await ctx.control.say!({ what: "matches", repoId: from.repoId, matches: { bytes: bytes.length, sha256: sha256Of(bytes) } });
      handed += 1;
    } catch (error) {
      failed += 1;
      ctx.log.step(`The matches of ${from.repo} could not be handed in: ${describe(error, ctx)}`);
    }
  }
  return `Matched ${handed} of ${inventories.length} repositor${inventories.length === 1 ? "y" : "ies"}${failed > 0 ? `, ${failed} not` : ""}.`;
}

const inventoryOf = (value: unknown) => {
  const read = readInventory(value);
  return typeof read === "string" ? null : read.inventory;
};
