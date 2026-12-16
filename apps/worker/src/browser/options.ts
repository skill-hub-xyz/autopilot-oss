import { DEFAULT_SCREENSHOT_WIDTHS, SCREENSHOT_LIMITS } from "@autopilot/core";
import { pageNameOf, plainName } from "./names";

/** What autopilot-browser is asked to do. */
export interface BrowserOptions {
  url: string;
  widths: number[];
  /** The page's name in the files' names. */
  page: string;
  /** The folder the pictures go to. */
  out: string;
  /** How long to wait for the page, the app's server coming up included. */
  timeoutMs: number;
  /** An element to wait for before the picture. */
  waitFor: string | null;
  /** A further wait after the page has settled, for what moves by script. */
  waitMs: number;
  /** The window's height. Null: by its width (see windowHeight). */
  height: number | null;
  /** The most of a page's height a picture takes, in CSS pixels. */
  maxHeight: number;
}

/** The narrowest and the widest window. */
const WIDTHS = { min: 200, max: 3_840 };
export const DEFAULT_TIMEOUT_S = 60;
export const DEFAULT_MAX_HEIGHT = 10_000;

export const USAGE = `Usage: autopilot-browser <address> [options]

Opens a page in a headless Chromium at each width, waits for it to settle, and saves a
full-page PNG for each width in the screenshots folder, named <page>-<width>.png. Prints
the page's console errors, its uncaught errors and the requests that failed.

Options:
  --widths <list>      widths in CSS pixels, separated by commas (default ${DEFAULT_SCREENSHOT_WIDTHS.join(",")})
  --name <page>        the page's name in the files' names (default: from the address)
  --out <folder>       where the pictures go (default: $AUTOPILOT_SCREENSHOTS)
  --wait-for <css>     wait until this element shows before the picture
  --wait <ms>          wait this much longer once the page has settled (default 300)
  --timeout <seconds>  how long to wait for the page, its server starting included (default ${DEFAULT_TIMEOUT_S})
  --height <px>        the window's height (default: 812 below 600 px wide, 1024 below 1024, else 900)
  --max-height <px>    the most of a long page a picture takes (default ${DEFAULT_MAX_HEIGHT})

A picture is at most ${SCREENSHOT_LIMITS.bytes / 1_000_000} MB: a page whose picture would weigh more is cut to its top part.

For a page that needs clicks or typing first, write a CommonJS script (.cjs) with Playwright,
whose library loads from any folder, and save its pictures in the same folder, named
<page>-<width>.png:
  const { chromium } = require("playwright");
  (async () => {
    const browser = await chromium.launch({ args: ["--disable-dev-shm-usage"] });
    const page = await browser.newPage({ viewport: { width: 375, height: 812 } });
    await page.goto("http://localhost:3000/");
    await page.click("text=Join");
    await page.screenshot({ path: process.env.AUTOPILOT_SCREENSHOTS + "/join-375.png", fullPage: true });
    await browser.close();
  })();
`;

/** The window's height for a width: a phone's, a tablet's or a laptop's. */
export function windowHeight(width: number): number {
  if (width < 600) return 812;
  if (width < 1_024) return 1_024;
  return 900;
}

const whole = (text: string | undefined, min: number, max: number): number | null => {
  if (text === undefined || !/^\d{1,6}$/.test(text)) return null;
  const value = Number(text);
  return value >= min && value <= max ? value : null;
};

/**
 * The command's arguments, read. A string says what is wrong with them. `help` when they ask
 * for the usage.
 */
export function readOptions(args: readonly string[], env: Readonly<Record<string, string | undefined>>): BrowserOptions | "help" | string {
  let url: string | null = null;
  const given = new Map<string, string>();
  for (let at = 0; at < args.length; at++) {
    const arg = args[at]!;
    if (arg === "-h" || arg === "--help") return "help";
    if (arg.startsWith("--")) {
      const [flag, inline] = arg.includes("=") ? [arg.slice(0, arg.indexOf("=")), arg.slice(arg.indexOf("=") + 1)] : [arg, undefined];
      const value = inline ?? args[++at];
      if (value === undefined) return `${flag} needs a value`;
      given.set(flag, value);
      continue;
    }
    if (url !== null) return `one address at a time: ${arg} is a second one`;
    url = arg;
  }
  const known = ["--widths", "--name", "--out", "--wait-for", "--wait", "--timeout", "--height", "--max-height"];
  const unknown = [...given.keys()].find((flag) => !known.includes(flag));
  if (unknown !== undefined) return `unknown option ${unknown}`;
  if (url === null) return "give the address of the page";
  // "localhost:3000/j/abc" has a port, not a scheme: a colon before a digit is a port's.
  if (!/^[a-z][a-z0-9+.-]*:(?!\d)/i.test(url)) url = `http://${url}`;
  try {
    const parsed = new URL(url);
    if (!["http:", "https:", "file:"].includes(parsed.protocol)) return "the address must be http, https or file";
  } catch {
    return `not an address: ${url}`;
  }

  let widths: number[] = [...DEFAULT_SCREENSHOT_WIDTHS];
  const listed = given.get("--widths");
  if (listed !== undefined) {
    const read = listed.split(",").map((width) => whole(width.trim().replace(/px$/i, ""), WIDTHS.min, WIDTHS.max));
    if (read.length === 0 || read.some((width) => width === null)) {
      return `--widths takes widths from ${WIDTHS.min} to ${WIDTHS.max}, separated by commas`;
    }
    widths = [...new Set(read as number[])];
  }
  const name = given.get("--name");
  const page = name === undefined ? pageNameOf(url) : plainName(name);
  if (page === "") return "--name needs letters or digits";
  const out = given.get("--out") ?? env.AUTOPILOT_SCREENSHOTS ?? "";
  if (out === "") return "say where the pictures go with --out, or set AUTOPILOT_SCREENSHOTS";

  const numbers: Record<string, [number, number, number | null]> = {
    "--timeout": [1, 1_800, DEFAULT_TIMEOUT_S],
    "--wait": [0, 60_000, 300],
    "--height": [200, 4_000, null],
    "--max-height": [200, SCREENSHOT_LIMITS.pixels, DEFAULT_MAX_HEIGHT],
  };
  const read: Record<string, number | null> = {};
  for (const [flag, [min, max, otherwise]] of Object.entries(numbers)) {
    const text = given.get(flag);
    if (text === undefined) {
      read[flag] = otherwise;
      continue;
    }
    const value = whole(text, min, max);
    if (value === null) return `${flag} takes a whole number from ${min} to ${max}`;
    read[flag] = value;
  }
  return {
    url,
    widths,
    page,
    out,
    timeoutMs: read["--timeout"]! * 1_000,
    waitFor: given.get("--wait-for") ?? null,
    waitMs: read["--wait"]!,
    height: read["--height"] ?? null,
    maxHeight: read["--max-height"]!,
  };
}

/** Lines that say the same thing are said once, with the widths they came at, and only so many. */
export class Findings {
  private readonly seen = new Map<string, number[]>();

  add(text: string, width: number): void {
    const line = text.replace(/\s+/g, " ").trim().slice(0, 400);
    if (line === "") return;
    const widths = this.seen.get(line) ?? [];
    if (!widths.includes(width)) widths.push(width);
    this.seen.set(line, widths);
  }

  get size(): number {
    return this.seen.size;
  }

  /** At most `max` lines, then how many more there were. */
  lines(allWidths: readonly number[], max = 20): string[] {
    const all = [...this.seen.entries()].map(([line, widths]) =>
      widths.length === allWidths.length || allWidths.length === 1 ? line : `${line} (at ${widths.join(", ")} px)`,
    );
    return all.length > max ? [...all.slice(0, max), `… and ${all.length - max} more`] : all;
  }
}

export const sizeText = (bytes: number): string =>
  bytes < 1_000_000 ? `${Math.max(1, Math.round(bytes / 1_000))} KB` : `${(bytes / 1_000_000).toFixed(1)} MB`;
