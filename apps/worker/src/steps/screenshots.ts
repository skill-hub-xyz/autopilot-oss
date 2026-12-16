import { lstat, opendir } from "node:fs/promises";
import path from "node:path";
import { PHASES, SCREENSHOT_LIMITS, screenshotLabel, type Screenshot } from "@autopilot/core";
import { SCREENSHOT_FILE, readShotName } from "../browser/names";
import { pngSize } from "../browser/png";
import type { Put } from "../events/transcript";
import type { StepKit } from "./kit";

/**
 * The screenshots a web run's agent took of the pages it changed, from the folder it saved
 * them in, to the person (docs/design/README.md, Screenshots).
 *
 * The folder is outside the agent's copy of the repository, so nothing in it reaches the pull
 * request as a file: the runner makes it, gives it to the agent with the copy, and names it to
 * Claude Code with --add-dir, so that Read may look at the pictures (see claudeArgs). The agent
 * fills it with autopilot-browser (browser/cli.ts) or a script of its own.
 *
 * Once Claude Code is done and every program of the agent's has ended, the runner lists the
 * folder and reads each file through `cat` run as the agent: a link the agent left there leads
 * only to what the agent could read itself. It takes PNG files only, whole ones, within the
 * limits (SCREENSHOT_LIMITS), and uploads each to an address the control function signs for
 * that object, its size and its type. The run's event that says so lists them, for the live
 * run page; the pull request lists them too.
 */

/** The folder's name, in the agent's own folder beside its copy of the repository. */
export const SCREENSHOTS_DIR = "screenshots";

/** The most entries of the folder that are looked at. */
const MAX_ENTRIES = 500;
/** The longest one file may take to read. */
const READ_MS = 30_000;
/** The longest one upload may take. */
const UPLOAD_MS = 60_000;
/** The pictures are of the change: their event is in the phase of the work, as an edit's is. */
const IMPLEMENT = PHASES.indexOf("Implement");

export interface SavedShots {
  /** What was uploaded, in the order the run page and the pull request show it. */
  shots: Screenshot[];
  /** What was not, a line each: "big.png: over 5 MB". */
  leftOut: string[];
}

interface Found {
  file: string;
  page: string;
  /** From the file's name, when it ends with one. */
  width: number | null;
}

/**
 * Uploads the folder's screenshots and says so on the screen. Never throws: a run whose
 * screenshots could not be saved goes on, and says why.
 */
export async function saveScreenshots(
  kit: StepKit,
  folder: string,
  put: Put = (url, init) => fetch(url, init),
): Promise<SavedShots> {
  const { ctx } = kit;
  const leftOut: string[] = [];
  let found: Found[];
  try {
    found = await listFolder(folder, leftOut);
  } catch (error) {
    ctx.log.step(`The screenshots could not be listed: ${kit.describe(error)}`);
    return { shots: [], leftOut: [] };
  }
  const ask = ctx.control.screenshotUrls;
  if (found.length > 0 && !ask) {
    ctx.log.step(`${found.length} screenshot(s) were taken, but this worker has no way to upload them`);
    return { shots: [], leftOut: [] };
  }

  // Each file is read whole before any is uploaded: the addresses are asked for all at once.
  const ready: { shot: Found; bytes: Buffer; width: number; height: number }[] = [];
  for (const shot of found) {
    if (ready.length === SCREENSHOT_LIMITS.count) {
      leftOut.push(`${shot.file}: more than ${SCREENSHOT_LIMITS.count} screenshots`);
      continue;
    }
    if (ctx.stopRequested?.() === true) return { shots: [], leftOut: [] };
    const read = await readAsAgent(kit, path.join(folder, shot.file));
    if (typeof read === "string") leftOut.push(`${shot.file}: ${read}`);
    else ready.push({ shot, ...read });
  }

  const shots: Screenshot[] = [];
  let urls: string[] | null = [];
  if (ready.length > 0 && ask) {
    urls = await ask.call(
      ctx.control,
      ready.map((one, i) => ({ n: i + 1, bytes: one.bytes.length })),
    );
    if (urls === null) {
      ctx.log.step("The control function gave no addresses to upload the screenshots to");
      leftOut.push("the control function gave no addresses to upload them to");
    }
  }
  for (const [i, one] of ready.entries()) {
    const url = urls?.[i];
    if (url === undefined) break;
    try {
      // The address is a credential for a few minutes: it is never logged.
      const answer = await put(url, {
        method: "PUT",
        headers: { "content-type": "image/png" },
        body: one.bytes,
        signal: AbortSignal.timeout(kit.within(UPLOAD_MS)),
      });
      if (!answer.ok) {
        leftOut.push(`${one.shot.file}: S3 answered ${answer.status}`);
        continue;
      }
    } catch (error) {
      leftOut.push(`${one.shot.file}: ${kit.describe(error)}`);
      continue;
    }
    shots.push({
      n: i + 1,
      // A name that looks like a credential is not shown.
      page: ctx.log.clean(one.shot.page) === one.shot.page ? one.shot.page : "page",
      width: one.shot.width ?? Math.min(one.width, SCREENSHOT_LIMITS.pixels),
      imageWidth: one.width,
      imageHeight: one.height,
      bytes: one.bytes.length,
    });
  }

  const cleaned = leftOut.map((line) => ctx.log.clean(line).slice(0, 200));
  for (const line of cleaned) ctx.log.step(`Left out a screenshot: ${line}`);
  if (shots.length > 0) {
    const total = shots.reduce((sum, shot) => sum + shot.bytes, 0);
    ctx.log.step(`Saved ${shots.length} screenshot(s): ${shots.map(screenshotLabel).join(", ")}`);
    kit.events.emit({
      phase: IMPLEMENT,
      kind: "run",
      title: shots.length === 1 ? "Saved 1 screenshot" : `Saved ${shots.length} screenshots`,
      meta: size(total),
      ...(cleaned.length > 0 ? { note: `Left out: ${cleaned.slice(0, 12).join("; ")}` } : {}),
      shots,
    });
  } else if (cleaned.length > 0) {
    kit.events.emit({
      phase: IMPLEMENT,
      kind: "run",
      title: "The screenshots were not saved",
      bad: true,
      note: cleaned.slice(0, 12).join("; "),
    });
  }
  return { shots, leftOut: cleaned };
}

/**
 * The PNG files in the folder by their names, sorted by page, then width. Anything else, a
 * folder, a link or a file of another name, is said and left out. The folder must be a folder
 * itself: one the agent swapped for a link is not followed.
 */
async function listFolder(folder: string, leftOut: string[]): Promise<Found[]> {
  const info = await lstat(folder).catch(() => null);
  if (info === null) return [];
  if (!info.isDirectory()) {
    leftOut.push(`${SCREENSHOTS_DIR}: not a folder any more`);
    return [];
  }
  const found: Found[] = [];
  let seen = 0;
  for await (const entry of await opendir(folder)) {
    if (++seen > MAX_ENTRIES) {
      leftOut.push(`more than ${MAX_ENTRIES} entries in the folder: the rest were not looked at`);
      break;
    }
    const plain = SCREENSHOT_FILE.test(entry.name);
    if (!plain) {
      // Only names the runner can show are said: a name of any characters is the agent's to choose.
      if (/^[\w.-]{1,100}$/.test(entry.name)) leftOut.push(`${entry.name}: not a .png file with a plain name`);
      continue;
    }
    if (!entry.isFile()) {
      leftOut.push(`${entry.name}: not a plain file`);
      continue;
    }
    const named = readShotName(entry.name);
    if (named !== null) found.push({ file: entry.name, page: named.page, width: named.width });
  }
  return found.sort(
    (a, b) =>
      a.page.localeCompare(b.page) || (a.width ?? Infinity) - (b.width ?? Infinity) || a.file.localeCompare(b.file),
  );
}

/** A file read as the agent, whole, when it is a PNG within the limits. A string says why not. */
async function readAsAgent(
  kit: StepKit,
  file: string,
): Promise<{ bytes: Buffer; width: number; height: number } | string> {
  const { ctx } = kit;
  let run;
  try {
    run = await ctx.exec("cat", ["--", file], {
      uid: ctx.agent.uid,
      gid: ctx.agent.gid,
      env: { PATH: ctx.path, HOME: ctx.agent.home, LANG: "C.UTF-8" },
      timeoutMs: kit.within(READ_MS),
      // Output longer than this is cut, and said to be: a file over the limit is never read whole.
      maxBytes: SCREENSHOT_LIMITS.bytes,
      keep: "head",
    });
  } catch (error) {
    return `not read: ${kit.describe(error)}`;
  }
  if (run.truncated) return `over ${size(SCREENSHOT_LIMITS.bytes)}`;
  if (run.code !== 0) return run.timedOut ? "not read in time" : "could not be read";
  const pixels = pngSize(run.raw);
  if (pixels === null) return "not a whole PNG file";
  if (pixels.width > SCREENSHOT_LIMITS.pixels || pixels.height > SCREENSHOT_LIMITS.pixels) {
    return `larger than ${SCREENSHOT_LIMITS.pixels} px`;
  }
  return { bytes: run.raw, ...pixels };
}

const size = (bytes: number) =>
  bytes < 1_000_000
    ? `${Math.max(1, Math.round(bytes / 1_000))} KB`
    : `${(bytes / 1_000_000).toFixed(1).replace(/\.0$/, "")} MB`;
