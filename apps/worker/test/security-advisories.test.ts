import type { RegistryFetch } from "../src/security/images/registry";
import { ClaudeAccess } from "../src/claude-access";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { gunzipSync, gzipSync } from "node:zlib";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { parseRunEventLine, type RunEvent } from "@autopilot/core";
import {
  ADVISORIES_TITLE,
  CVE_INDEX,
  readAdvisoriesNote,
  readAdvisoriesResult,
  readRematch,
  type DataManifest,
  type Inventory,
} from "@autopilot/core/security";
import { RunEvents } from "../src/emit";
import type { Exec } from "../src/exec";
import { RunLog } from "../src/log";
import { MODES, decideSignIn, needsClaudeToken, runTaskMode, taskRunId, type TaskContext } from "../src/modes";
import { runAdvisories, type AdvisoriesOptions } from "../src/modes/advisories";
import { sha256Of, type Download, type Upload } from "../src/security/data-files";
import { EPSS_URL, KEV_URL, NVD_FEED, OSV_BUCKET, OSV_ECOSYSTEMS } from "../src/security/gather";
import { LODASH_CVE, LODASH_RECORD, indexOf, zipOf } from "./security-fixtures";

/**
 * The gathering of the vulnerability data, with stand-ins for every publisher, the control
 * function and the bucket: what is gathered, what is uploaded and handed in, what is kept from
 * before when a publisher is down, and each kept inventory matched against the new data.
 */

let root: string;

beforeEach(() => {
  root = realpathSync(mkdtempSync(path.join(tmpdir(), "autopilot-security-advisories-")));
  mkdirSync(path.join(root, "work"));
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

const RUN = "0123456789ab";
const COMMIT = "2".repeat(40);
const NOW = Date.parse("2026-12-11T06:00:00Z");

const inventory: Inventory = {
  v: 1,
  repo: "acme/shop",
  commit: COMMIT,
  at: "2026-12-10T06:00:00.000Z",
  packages: [{ ecosystem: "npm", name: "lodash", version: "4.17.20", path: "package-lock.json", direct: false, image: null }],
};

const nvdFeed = gzipSync(
  JSON.stringify({
    format: "NVD_CVE",
    version: "2.0",
    vulnerabilities: [
      {
        cve: {
          id: "CVE-2021-23337",
          vulnStatus: "Analyzed",
          published: "2021-02-15T13:15:12.560",
          lastModified: "2024-11-21T05:51:31.643",
          metrics: { cvssMetricV31: [{ source: "nvd@nist.gov", type: "Primary", cvssData: { version: "3.1", vectorString: "CVSS:3.1/AV:N/AC:L/PR:H/UI:N/S:U/C:H/I:H/A:H", baseScore: 7.2 } }] },
          weaknesses: [{ description: [{ lang: "en", value: "CWE-94" }] }],
        },
      },
    ],
  }),
);
const kev = JSON.stringify({ catalogVersion: "2026.12.10", vulnerabilities: [{ cveID: "CVE-2021-23337", dateAdded: "2024-01-10", knownRansomwareCampaignUse: "Unknown" }] });
const epss = gzipSync("#model_version:v2025.03.14,score_date:2026-12-10T00:00:00+0000\ncve,epss,percentile\nCVE-2021-23337,0.01230,0.85000\nCVE-2024-0001,0.5,0.99\n");
const npmZip = zipOf({ "GHSA-35jh-r3h4-6jhm.json": JSON.stringify(LODASH_RECORD) });

/** The publishers: what each address answers. An address not here answers 404. */
function publishers(change: Record<string, Buffer | string | number> = {}): { download: Download; asked: string[] } {
  const answers: Record<string, Buffer | string | number> = {
    [`${OSV_BUCKET}/npm/all.zip`]: npmZip,
    [NVD_FEED(2021)]: nvdFeed,
    [KEV_URL]: kev,
    [EPSS_URL]: epss,
    ...change,
  };
  const asked: string[] = [];
  return {
    asked,
    download: async (url) => {
      asked.push(url);
      const answer = answers[url];
      if (answer === undefined || typeof answer === "number") return new Response("no", { status: typeof answer === "number" ? answer : 404 });
      return new Response(new Uint8Array(Buffer.from(answer)));
    },
  };
}

function task(inputs: () => unknown) {
  const lines: string[] = [];
  const log = new RunLog(Date.now, () => undefined);
  const said: unknown[] = [];
  const results: unknown[] = [];
  const uploads: { asked: Record<string, unknown>; body: Buffer }[] = [];
  let asked: Record<string, unknown> | null = null;
  const exec: Exec = async (command) => {
    throw new Error(`${command} was started: the gathering runs no program`);
  };
  const ctx: TaskContext = {
    control: {
      input: async () => inputs(),
      result: async (result) => void results.push(structuredClone(result)),
      uploadUrl: async () => null,
      uploadFor: async (what) => {
        asked = what;
        return { url: `https://bucket.s3.amazonaws.com/${String(what.name ?? what.what)}`, contentType: "application/octet-stream", bytes: what.bytes };
      },
      say: async (note) => {
        said.push(structuredClone(note));
        return {};
      },
    },
    exec,
    log,
    events: new RunEvents(RUN, log, (line) => lines.push(line)),
    workDir: path.join(root, "work"),
    runId: RUN,
    home: path.join(root, "home"),
    path: "/usr/bin:/bin",
    agent: { home: path.join(root, "home") },
    reviewer: { home: path.join(root, "home") },
    claudeCommand: ["false"],
    codexCommand: ["false"],
    claude: ClaudeAccess.direct("unused"),
    mcpTokens: {},
    deadlineAt: Date.now() + 10 * 60_000,
    now: () => NOW,
    stopRequested: () => false,
  };
  const upload: Upload = async (_url, headers, body) => {
    expect(headers["content-length"]).toBe(String(asked!.bytes));
    uploads.push({ asked: asked!, body: Buffer.isBuffer(body) ? body : readFileSync(body.file) });
    return { ok: true, status: 200 };
  };
  const events = () => lines.map((line) => parseRunEventLine(line) as RunEvent);
  return { ctx, said, results, uploads, upload, events };
}

/** The inventory, served at its signed address. */
const inventoryBytes = Buffer.from(JSON.stringify(inventory));
const signed = (pieces: Record<string, Buffer>): Download => async (url) => {
  const name = url.replace("https://bucket.s3.amazonaws.com/", "");
  const bytes = name === "inventory/42" ? inventoryBytes : pieces[name];
  return bytes ? new Response(new Uint8Array(bytes)) : new Response("no", { status: 404 });
};

const ALL = ["osv", "nvd", "cisa-kev", "epss"];
const inputOf = (data: unknown = null, sources = ALL) => ({
  kind: "advisories",
  sources,
  data,
  inventories: [{ repoId: 42, repo: "acme/shop", commit: COMMIT, url: "https://bucket.s3.amazonaws.com/inventory/42", bytes: inventoryBytes.length }],
});

const options = (stand: ReturnType<typeof task>, download: Download, pieces: Record<string, Buffer> = {}): AdvisoriesOptions => ({
  publicDownload: download,
  download: signed(pieces),
  upload: stand.upload,
  nvdYears: [2021],
});

describe("the gathering of the vulnerability data", () => {
  it("gathers each source from its publisher, uploads the pieces, hands in the manifest, and matches every inventory", async () => {
    const stand = task(() => inputOf());
    const { download, asked } = publishers();
    expect(await runAdvisories(stand.ctx, options(stand, download))).toBe(0);
    // Only the publishers' own addresses.
    for (const url of asked) expect(url).toMatch(/^https:\/\/(osv-vulnerabilities\.storage\.googleapis\.com|nvd\.nist\.gov|www\.cisa\.gov|epss\.empiricalsecurity\.com)\//);
    expect(asked).toContain(`${OSV_BUCKET}/GitHub%20Actions/all.zip`);

    // The pieces: npm's archive as published, and the index.
    const pieces = stand.uploads.filter((one) => one.asked.what === "piece");
    expect(pieces.map((one) => one.asked.name)).toEqual(["osv/npm.zip", CVE_INDEX]);
    expect(pieces[0]!.body.equals(npmZip)).toBe(true);
    const index = gunzipSync(pieces[1]!.body).toString().trim().split("\n").map((line) => JSON.parse(line));
    expect(index.map((one) => one.id)).toEqual(["CVE-2021-23337", "CVE-2024-0001"]);
    expect(index[0]).toEqual({
      id: "CVE-2021-23337",
      cvss: [{ score: 7.2, vector: "CVSS:3.1/AV:N/AC:L/PR:H/UI:N/S:U/C:H/I:H/A:H", version: "3.1", by: "nvd" }],
      cwes: ["CWE-94"],
      exploited: { since: "2024-01-10", ransomware: false },
      epss: { score: 0.0123, percentile: 0.85 },
      published: "2021-02-15T13:15:12.560Z",
      modified: "2024-11-21T05:51:31.643Z",
    });

    // The manifest, as the control function reads it, naming every piece at its size and hash.
    const note = readAdvisoriesNote(stand.said[0]);
    if (typeof note === "string" || note.what !== "data") throw new Error(String(note));
    const manifest = note.data;
    expect(manifest).toMatchObject({ version: "20261211T060000Z", runId: RUN });
    expect(manifest.pieces.map((one) => [one.name, one.bytes, one.sha256])).toEqual(pieces.map((one) => [one.asked.name, one.body.length, sha256Of(one.body)]));
    expect(manifest.sources.map((one) => [one.name, one.ok])).toEqual([
      ["osv", true],
      ["nvd", true],
      ["cisa-kev", true],
      ["epss", true],
      ["trivy-db", false],
    ]);
    // The ecosystems the stand-in publisher does not have (404) are said, not hidden, and are no failure.
    expect(manifest.sources[0]!.note).toMatch(/^OSV does not publish .*PyPI/);
    expect(manifest.sources[0]!.note).not.toContain("Not gathered");

    // The repository's matches: uploaded, then handed in, one call.
    const matches = stand.uploads.find((one) => one.asked.what === "matches")!;
    expect(matches.asked.repoId).toBe(42);
    expect(stand.said[1]).toEqual({ what: "matches", repoId: 42, matches: { bytes: matches.body.length, sha256: sha256Of(matches.body) } });
    const rematch = readRematch(JSON.parse(matches.body.toString()));
    if (typeof rematch === "string") throw new Error(rematch);
    expect(rematch).toMatchObject({ data: "20261211T060000Z", repoId: 42, repo: "acme/shop", commit: COMMIT, ok: true });
    expect(rematch.findings).toHaveLength(1);
    expect(rematch.findings[0]!.vulnerability).toMatchObject({ id: "CVE-2021-23337", exploited: { since: "2024-01-10" }, fixedIn: "4.17.21" });

    expect(readAdvisoriesResult(stand.results[0])).toMatchObject({ status: "done" });
    const events = stand.events();
    expect(events[0]).toMatchObject({ kind: "run", title: ADVISORIES_TITLE });
    expect(events.at(-1)).toMatchObject({ kind: "end", status: "done" });
  });

  it("keeps from before what a publisher that is down cannot give, and uploads nothing that did not change", async () => {
    const before: Record<string, Buffer> = { "osv/npm.zip": npmZip, [CVE_INDEX]: indexOf([LODASH_CVE]) };
    const kept: DataManifest = {
      v: 1,
      version: "20261210T060000Z",
      builtAt: "2026-12-10T06:00:00.000Z",
      runId: "aaaaaaaaaaaa",
      sources: [
        { name: "osv", ok: true, at: "2026-12-10T06:00:00.000Z", records: 1, note: "" },
        { name: "nvd", ok: true, at: "2026-12-10T06:00:00.000Z", records: 1, note: "" },
        { name: "cisa-kev", ok: true, at: "2026-12-10T06:00:00.000Z", records: 1, note: "" },
        { name: "epss", ok: true, at: "2026-12-10T06:00:00.000Z", records: 1, note: "" },
      ],
      pieces: Object.entries(before).map(([name, bytes]) => ({ name, ecosystem: name.startsWith("osv/") ? "npm" : null, bytes: bytes.length, sha256: sha256Of(bytes), at: "2026-12-10T06:00:00.000Z" })),
    };
    const data = { manifest: kept, urls: Object.fromEntries(Object.keys(before).map((name) => [name, `https://bucket.s3.amazonaws.com/${name}`])) };
    const stand = task(() => inputOf(data));
    // NVD and CISA are down today.
    const { download } = publishers({ [NVD_FEED(2021)]: 503, [KEV_URL]: 500 });
    expect(await runAdvisories(stand.ctx, options(stand, download, before))).toBe(0);

    // npm's archive is the one kept: not uploaded again, and the manifest keeps its time.
    const note = readAdvisoriesNote(stand.said[0]);
    if (typeof note === "string" || note.what !== "data") throw new Error(String(note));
    expect(stand.uploads.filter((one) => one.asked.what === "piece").map((one) => one.asked.name)).toEqual([CVE_INDEX]);
    expect(note.data.pieces.find((one) => one.name === "osv/npm.zip")).toEqual(kept.pieces[0]);
    expect(note.data.sources.find((one) => one.name === "nvd")).toMatchObject({ ok: false, note: "Not gathered: 2021." });
    expect(note.data.sources.find((one) => one.name === "cisa-kev")).toMatchObject({ ok: false, records: 1 });
    // The new index still has NVD's score and CISA's word, from the last one.
    const index = gunzipSync(stand.uploads.find((one) => one.asked.name === CVE_INDEX)!.body).toString();
    const lodash = JSON.parse(index.split("\n").find((line) => line.includes("CVE-2021-23337"))!);
    expect(lodash).toMatchObject({ cvss: [{ score: 7.2, by: "nvd" }], exploited: { since: "2024-01-10" }, epss: { score: 0.0123 } });
  });

  it("an OSV archive that is down or broken leaves the source not ok; one OSV does not publish (404) does not", async () => {
    const stand = task(() => inputOf());
    const { download } = publishers({ [`${OSV_BUCKET}/PyPI/all.zip`]: 503, [`${OSV_BUCKET}/Go/all.zip`]: "not a zip" });
    expect(await runAdvisories(stand.ctx, options(stand, download))).toBe(0);
    const note = readAdvisoriesNote(stand.said[0]);
    if (typeof note === "string" || note.what !== "data") throw new Error(String(note));
    const osv = note.data.sources.find((one) => one.name === "osv")!;
    expect(osv.ok).toBe(false);
    expect(osv.note).toContain("Not gathered, kept from before: PyPI, Go.");
    expect(osv.note).toContain("OSV does not publish Maven");
  });

  it("asks OSV only for ecosystems it publishes", () => {
    // OSV's own list (https://osv-vulnerabilities.storage.googleapis.com/ecosystems.txt, 2026-12-11), the names Autopilot gathers among them.
    const published = ["npm", "PyPI", "Go", "Maven", "crates.io", "RubyGems", "NuGet", "Packagist", "Pub", "Hex", "SwiftURL", "Hackage", "CRAN", "Bitnami", "GitHub Actions"];
    for (const ecosystem of OSV_ECOSYSTEMS) expect(published).toContain(ecosystem);
    expect(OSV_ECOSYSTEMS).not.toContain("ConanCenter");
  });

  it("gathers nothing from a source that is switched off", async () => {
    const stand = task(() => inputOf(null, ["nvd"]));
    const { download, asked } = publishers();
    expect(await runAdvisories(stand.ctx, options(stand, download))).toBe(0);
    expect(asked).toEqual([NVD_FEED(2021)]);
    const note = readAdvisoriesNote(stand.said[0]);
    if (typeof note === "string" || note.what !== "data") throw new Error(String(note));
    expect(note.data.sources.map((one) => [one.name, one.ok, one.note])).toEqual([
      ["osv", false, "Switched off in Settings: kept from before."],
      ["nvd", true, ""],
      ["cisa-kev", false, "Switched off in Settings: kept from before."],
      ["epss", false, "Switched off in Settings: kept from before."],
      ["trivy-db", false, "Switched off in Settings: kept from before."],
    ]);
  });

  it("gathers Trivy's database as one piece, from its registry with no credential, and keeps the last one when it cannot", async () => {
    const db = Buffer.from("trivy db tar.gz");
    const dbDigest = `sha256:${sha256Of(db)}`;
    const layer = { mediaType: "application/vnd.aquasec.trivy.db.layer.v1.tar+gzip", digest: dbDigest, size: db.length };
    const asked: string[] = [];
    const registryFetch: RegistryFetch = async (url, init) => {
      asked.push(url);
      expect(init.headers.authorization ?? "").not.toMatch(/basic/i);
      if (url === "https://mirror.gcr.io/v2/aquasec/trivy-db/manifests/2") return Response.json({ schemaVersion: 2, layers: [layer] });
      if (url === `https://mirror.gcr.io/v2/aquasec/trivy-db/blobs/${dbDigest}`) return new Response(new Uint8Array(db));
      return new Response("", { status: 404 });
    };
    const stand = task(() => inputOf(null, ["trivy-db"]));
    const { download } = publishers();
    expect(await runAdvisories(stand.ctx, { ...options(stand, download), registryFetch })).toBe(0);
    const note = readAdvisoriesNote(stand.said[0]);
    if (typeof note === "string" || note.what !== "data") throw new Error(String(note));
    expect(note.data.pieces.find((one) => one.name === "trivy/db.tar.gz")).toMatchObject({ bytes: db.length, sha256: sha256Of(db), ecosystem: null });
    expect(note.data.sources.find((one) => one.name === "trivy-db")).toMatchObject({ ok: true, note: "From mirror.gcr.io/aquasec/trivy-db:2." });
    expect(stand.uploads.find((one) => one.asked.name === "trivy/db.tar.gz")!.body).toEqual(db);

    // Both registries refuse today: the piece kept before stays, and the source says it was not fetched.
    const kept = note.data;
    const again = task(() => inputOf({ manifest: kept, urls: {} }, ["trivy-db"]));
    expect(await runAdvisories(again.ctx, { ...options(again, download), registryFetch: async () => new Response("", { status: 429 }) })).toBe(0);
    const second = readAdvisoriesNote(again.said[0]);
    if (typeof second === "string" || second.what !== "data") throw new Error(String(second));
    expect(second.data.pieces.find((one) => one.name === "trivy/db.tar.gz")).toEqual(kept.pieces.find((one) => one.name === "trivy/db.tar.gz"));
    expect(second.data.sources.find((one) => one.name === "trivy-db")).toMatchObject({ ok: false, note: "It could not be fetched: kept from before." });
  });

  it("names its own run in the manifest, and hands in nothing without one", async () => {
    const stand = task(() => inputOf());
    const { download } = publishers();
    expect(await runAdvisories(stand.ctx, options(stand, download))).toBe(0);
    expect((stand.said[0] as { data: DataManifest }).data.runId).toBe(RUN);

    const without = task(() => inputOf());
    without.ctx.runId = "";
    expect(await runAdvisories(without.ctx, options(without, publishers().download))).toBe(1);
    expect(without.said).toEqual([]);
    expect(without.results).toEqual([{ status: "failed", summary: expect.stringContaining("does not know its own run id") }]);
  });

  it("a task's context carries the run id the worker is started with, and only a real one", () => {
    expect(taskRunId({ AUTOPILOT_RUN_ID: RUN })).toBe(RUN);
    expect(taskRunId({ AUTOPILOT_RUN_ID: "not-a-run" })).toBe("");
    expect(taskRunId({})).toBe("");
  });

  it("goes ahead on a fresh install with no Claude token saved yet: it runs no Claude Code, so nothing signs in", async () => {
    const stand = task(() => inputOf());
    // As the worker's main makes it with no token: the relay, with nothing to send on.
    let checks = 0;
    const access = ClaudeAccess.relayed({
      token: "",
      check: async () => {
        checks += 1;
        return "exit 0";
      },
      log: stand.ctx.log,
      events: stand.ctx.events,
    });
    stand.ctx.claude = access;
    expect(needsClaudeToken("advisories")).toBe(false);
    const { download } = publishers();
    try {
      await decideSignIn("advisories", access);
      expect(await runTaskMode((ctx) => runAdvisories(ctx, options(stand, download)), stand.ctx)).toBe(0);
    } finally {
      await access.close();
    }
    expect(checks).toBe(0);
    expect(access.fact()).toBeUndefined();
    expect(readAdvisoriesResult(stand.results[0])).toMatchObject({ status: "done" });
    expect(stand.said.map((one) => (one as { what: string }).what)).toEqual(["data", "matches"]);
  });

  it("fails, saying why, on an input it cannot use, and hands in no data", async () => {
    const stand = task(() => ({ kind: "scan" }));
    expect(await runTaskMode(MODES.advisories, stand.ctx)).toBe(1);
    expect(stand.said).toEqual([]);
    expect(stand.results).toEqual([{ status: "failed", summary: expect.stringContaining("unusable") }]);
  });

  it("a repository whose inventory cannot be had is said, and the others are matched", async () => {
    const stand = task(() => ({
      ...inputOf(),
      inventories: [
        { repoId: 7, repo: "acme/gone", commit: COMMIT, url: "https://bucket.s3.amazonaws.com/inventory/7", bytes: 10 },
        ...inputOf().inventories,
      ],
    }));
    const { download } = publishers();
    expect(await runAdvisories(stand.ctx, options(stand, download))).toBe(0);
    expect(stand.said.filter((one) => (one as { what: string }).what === "matches")).toHaveLength(1);
    expect(readAdvisoriesResult(stand.results[0])?.summary).toContain("Matched 1 of 2 repositories, 1 not.");
  });
});
