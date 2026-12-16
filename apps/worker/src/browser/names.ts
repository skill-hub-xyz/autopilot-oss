import { SCREENSHOT_LIMITS, SCREENSHOT_PAGE } from "@autopilot/core";

/**
 * How screenshots are named, between the one who saves them (autopilot-browser, or the agent's
 * own script) and the runner, which uploads them: `<page>-<width>.png`, such as
 * `invite-landing-375.png`. The run page labels each picture with its page and width from it.
 */

/** A file the runner takes: plain characters, ending in .png. Any other file in the folder is left out. */
export const SCREENSHOT_FILE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,99}\.png$/i;

/** The width at the end of a name: "-375", or "-375px". */
const WIDTH_AT_END = /^(.*?)[-_](\d{2,5})(?:px)?$/i;

/**
 * What a file's name says: its page, and the width it was taken at when the name ends with
 * one. Null for a name the runner does not take.
 */
export function readShotName(file: string): { page: string; width: number | null } | null {
  if (!SCREENSHOT_FILE.test(file)) return null;
  const stem = file.slice(0, -".png".length);
  const sized = WIDTH_AT_END.exec(stem);
  const width = sized ? Number(sized[2]) : null;
  const usable = width !== null && width >= 1 && width <= SCREENSHOT_LIMITS.pixels;
  const page = (usable ? sized![1]! : stem).replace(/[._-]+$/, "").slice(0, SCREENSHOT_LIMITS.page);
  return { page: SCREENSHOT_PAGE.test(page) ? page : "page", width: usable ? width : null };
}

/**
 * A page's name from its address, for the file: its path in plain characters. The query is
 * left out. A single-page app's route after "#" counts as the path. "/" is "home".
 */
export function pageNameOf(address: string): string {
  let path: string;
  try {
    const url = new URL(address);
    const route = url.hash.startsWith("#/") ? url.hash.slice(1).split("?")[0]! : "";
    path = url.protocol === "file:" ? (url.pathname.split("/").pop() ?? "") : `${url.pathname}${route}`;
  } catch {
    path = address;
  }
  return plainName(path) || "home";
}

/** A name in plain characters: lower case, words joined by dashes, at most the page limit long. */
export function plainName(text: string): string {
  return text
    .toLowerCase()
    .replace(/\.html?$/, "")
    .replace(/[^a-z0-9]+/g, "-")
    .slice(0, SCREENSHOT_LIMITS.page)
    .replace(/^-+|-+$/g, "");
}

/** The file a page's picture at one width goes to. */
export const shotFile = (page: string, width: number): string => `${page}-${width}.png`;
