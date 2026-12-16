import { mkdir, readFile } from "node:fs/promises";
import path from "node:path";
import { SCREENSHOT_LIMITS } from "@autopilot/core";
import { shotFile } from "./names";
import { Findings, USAGE, readOptions, sizeText, windowHeight, type BrowserOptions } from "./options";
import { pngSize } from "./png";

/**
 * autopilot-browser: the agent's look at a web page, as a developer opens it. One command does
 * the common job: open an address at a few widths, wait for the page to settle, save a
 * full-page picture of it at each width, and say what went wrong in it. Claude Code then looks
 * at the pictures with its Read tool. The runner uploads what is in the folder once Claude Code
 * is done (screenshots.ts), and the live run page shows it.
 *
 * Chromium is Playwright's own build, pinned in the image with the library (see the Dockerfile).
 * It runs as the agent, without Chromium's sandbox: the sandbox needs user namespaces, and a
 * container under Docker's default limits may not create them, nor may a task on Fargate (the
 * same refusal bubblewrap meets: docs/claude-code-headless.md). What a renderer could do without
 * it, the agent's own commands can do already: it is the same unprivileged user.
 *
 * Bundled on its own into dist/autopilot-browser.cjs. The library is loaded from the image, not
 * bundled: its version is the image's.
 */

/** The parts of Playwright this command uses, as the pinned version has them. */
interface Request {
  method(): string;
  url(): string;
  failure(): { errorText: string } | null;
  isNavigationRequest(): boolean;
}
interface Response {
  status(): number;
  url(): string;
  request(): Request;
}
interface ConsoleMessage {
  type(): string;
  text(): string;
  location(): { url?: string; lineNumber?: number };
}
interface Page {
  on(event: "console", listener: (message: ConsoleMessage) => void): void;
  on(event: "pageerror", listener: (error: Error) => void): void;
  on(event: "requestfailed", listener: (request: Request) => void): void;
  on(event: "response", listener: (response: Response) => void): void;
  goto(url: string, options: { waitUntil: "load"; timeout: number }): Promise<Response | null>;
  waitForLoadState(state: "networkidle", options: { timeout: number }): Promise<void>;
  waitForSelector(selector: string, options: { state: "visible"; timeout: number }): Promise<unknown>;
  waitForTimeout(ms: number): Promise<void>;
  evaluate<T>(script: string): Promise<T>;
  screenshot(options: {
    path: string;
    fullPage: boolean;
    clip?: { x: number; y: number; width: number; height: number };
    animations: "disabled";
    type: "png";
    timeout: number;
  }): Promise<Buffer>;
}
interface Context {
  newPage(): Promise<Page>;
  close(): Promise<void>;
}
interface Browser {
  newContext(options: {
    viewport: { width: number; height: number };
    deviceScaleFactor: number;
    ignoreHTTPSErrors: boolean;
    reducedMotion: "reduce";
    locale: string;
  }): Promise<Context>;
  close(): Promise<void>;
  version(): string;
}
interface Playwright {
  chromium: { launch(options: { chromiumSandbox: boolean; args: string[]; timeout: number }): Promise<Browser> };
}

/** How long a page may take to have no requests under way, at most, before the picture is taken anyway. */
const IDLE_MS = 10_000;
/** A server still starting answers the address with one of these: the page is asked for again. */
const NOT_UP = /ERR_CONNECTION_REFUSED|ERR_CONNECTION_RESET|ERR_EMPTY_RESPONSE|ERR_ADDRESS_UNREACHABLE|ERR_SOCKET_NOT_CONNECTED/;

/** Scrolls through the page and back, so that what loads on sight loads. Runs in the page. */
const SCROLL_THROUGH = `(async () => {
  const end = Math.min(document.documentElement.scrollHeight, ${SCREENSHOT_LIMITS.pixels});
  for (let y = 0; y < end; y += window.innerHeight) {
    window.scrollTo(0, y);
    await new Promise((done) => setTimeout(done, 80));
  }
  window.scrollTo(0, 0);
  if (document.fonts) await document.fonts.ready;
})()`;
const PAGE_SIZE = `({
  height: Math.max(document.documentElement.scrollHeight, document.body ? document.body.scrollHeight : 0),
  width: document.documentElement.scrollWidth,
  title: document.title,
  text: document.body ? document.body.innerText.trim().length : 0,
})`;

const sleep = (ms: number) => new Promise<void>((done) => setTimeout(done, ms));
const say = (line = "") => process.stdout.write(`${line}\n`);
const message = (error: unknown) => (error instanceof Error ? error.message : String(error)).split("\n")[0]!.slice(0, 300);

async function main(): Promise<number> {
  const options = readOptions(process.argv.slice(2), process.env);
  if (options === "help") {
    say(USAGE);
    return 0;
  }
  if (typeof options === "string") {
    process.stderr.write(`autopilot-browser: ${options}\n\n${USAGE}`);
    return 2;
  }
  // The browsers are installed beside the library in the image.
  process.env.PLAYWRIGHT_BROWSERS_PATH ||= path.join(__dirname, "browsers");
  let playwright: Playwright;
  try {
    playwright = require("playwright") as Playwright;
  } catch {
    process.stderr.write("autopilot-browser: Playwright is not installed here.\n");
    return 1;
  }
  await mkdir(options.out, { recursive: true });
  const browser = await playwright.chromium.launch({
    // Chromium's sandbox needs user namespaces, which the container may not create: see above.
    // Tried in the worker image: "No usable sandbox!" (docs/claude-code-headless.md).
    chromiumSandbox: false,
    // Docker and Fargate give a container a small /dev/shm: Chromium keeps that memory in /tmp.
    args: ["--disable-dev-shm-usage"],
    timeout: 60_000,
  });
  try {
    return await takeAll(browser, options);
  } finally {
    await browser.close().catch(() => undefined);
  }
}

async function takeAll(browser: Browser, options: BrowserOptions): Promise<number> {
  const errors = new Findings();
  const failed = new Findings();
  const notes = new Findings();
  let saved = 0;
  say(`${options.url} in Chromium ${browser.version()}`);
  for (const width of options.widths) {
    try {
      say(`  ${width} px: ${await takeOne(browser, options, width, { errors, failed, notes })}`);
      saved += 1;
    } catch (error) {
      say(`  ${width} px: no picture. ${message(error)}`);
    }
  }
  const all = options.widths;
  if (notes.size > 0) for (const line of notes.lines(all)) say(line);
  say(errors.size === 0 ? "Console errors: none" : "Console errors:");
  for (const line of errors.lines(all)) say(`  ${line}`);
  say(failed.size === 0 ? "Failed requests: none" : "Failed requests:");
  for (const line of failed.lines(all)) say(`  ${line}`);
  return saved === options.widths.length ? 0 : 1;
}

async function takeOne(
  browser: Browser,
  options: BrowserOptions,
  width: number,
  found: { errors: Findings; failed: Findings; notes: Findings },
): Promise<string> {
  const height = options.height ?? windowHeight(width);
  const context = await browser.newContext({
    viewport: { width, height },
    deviceScaleFactor: 1,
    // A development server may serve https with a certificate of its own.
    ignoreHTTPSErrors: true,
    reducedMotion: "reduce",
    locale: "en-US",
  });
  try {
    const page = await context.newPage();
    page.on("console", (entry) => {
      if (entry.type() !== "error") return;
      const where = entry.location();
      const at = where.url ? ` (${where.url}${where.lineNumber ? `:${where.lineNumber}` : ""})` : "";
      found.errors.add(`${entry.text()}${at}`, width);
    });
    page.on("pageerror", (error) => found.errors.add(`Uncaught: ${message(error)}`, width));
    // Until the page opens, a server that is still starting refuses it: that is waited out, not a fault.
    let opened = false;
    page.on("requestfailed", (request) => {
      const why = request.failure()?.errorText ?? "failed";
      if (!opened && request.isNavigationRequest() && NOT_UP.test(why)) return;
      found.failed.add(`${request.method()} ${request.url()}: ${why}`, width);
    });
    page.on("response", (response) => {
      if (response.status() >= 400) {
        found.failed.add(`${response.request().method()} ${response.url()}: HTTP ${response.status()}`, width);
      }
    });

    const deadline = Date.now() + options.timeoutMs;
    const answer = await open(page, options.url, deadline);
    opened = true;
    if (answer !== null && answer.status() >= 400) found.notes.add(`The page itself answered HTTP ${answer.status()}.`, width);
    const left = () => Math.max(1_000, deadline - Date.now());
    if (!(await idle(page, Math.min(IDLE_MS, left())))) {
      found.notes.add("The page kept loading: the picture was taken before every request had ended.", width);
    }
    if (options.waitFor !== null) {
      await page.waitForSelector(options.waitFor, { state: "visible", timeout: left() });
    }
    await page.evaluate(SCROLL_THROUGH);
    await idle(page, Math.min(5_000, left()));
    if (options.waitMs > 0) await page.waitForTimeout(options.waitMs);

    const size = await page.evaluate<{ height: number; width: number; title: string; text: number }>(PAGE_SIZE);
    // An app that throws before it renders leaves a blank page, and its picture looks fine.
    if (size.text === 0) found.notes.add("The page shows no text: the app may not have rendered. See the console errors.", width);
    if (size.width > width) {
      found.notes.add(`The page is wider than the window at ${width} px: ${size.width} px. Something overflows.`, width);
    }
    const file = path.join(options.out, shotFile(options.page, width));
    let taken = Math.min(size.height, options.maxHeight);
    const shoot = (cut: number | null) =>
      page.screenshot({
        path: file,
        fullPage: true,
        ...(cut === null ? {} : { clip: { x: 0, y: 0, width: size.width, height: cut } }),
        animations: "disabled",
        type: "png",
        timeout: 60_000,
      });
    let picture = await shoot(size.height > options.maxHeight ? taken : null);
    // Too heavy to upload: the top part of the page, halved until it fits.
    while (picture.length > SCREENSHOT_LIMITS.bytes && taken / 2 >= height) {
      taken = Math.floor(taken / 2);
      picture = await shoot(taken);
    }
    const pixels = pngSize(await readFile(file));
    const cutNote =
      size.height > taken ? `, the top ${taken} of ${size.height} px` : "";
    const heavy = picture.length > SCREENSHOT_LIMITS.bytes ? `. Over ${sizeText(SCREENSHOT_LIMITS.bytes)}: Autopilot will not upload it` : "";
    const titled = size.title.trim() ? ` "${size.title.trim().slice(0, 80)}"` : "";
    return `${file}${titled}, ${pixels ? `${pixels.width} × ${pixels.height}` : "?"} px${cutNote}, ${sizeText(picture.length)}${heavy}`;
  } finally {
    await context.close().catch(() => undefined);
  }
}

/** Opens the address, asking again while its server is not up yet, until the deadline. */
async function open(page: Page, url: string, deadline: number): Promise<Response | null> {
  for (;;) {
    try {
      return await page.goto(url, { waitUntil: "load", timeout: Math.max(1_000, deadline - Date.now()) });
    } catch (error) {
      if (!NOT_UP.test(message(error)) || Date.now() + 2_000 >= deadline) throw error;
      await sleep(2_000);
    }
  }
}

/** Waits until no request has been under way for a moment. False when that did not come in time. */
async function idle(page: Page, timeoutMs: number): Promise<boolean> {
  try {
    await page.waitForLoadState("networkidle", { timeout: timeoutMs });
    return true;
  } catch {
    return false;
  }
}

main().then(
  (code) => process.exit(code),
  (error: unknown) => {
    process.stderr.write(`autopilot-browser: ${message(error)}\n`);
    process.exit(1);
  },
);
