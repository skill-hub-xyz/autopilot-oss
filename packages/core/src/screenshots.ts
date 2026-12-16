/**
 * The screenshots a coding run takes of the pages it changes (docs/design/README.md,
 * Screenshots).
 *
 * The agent saves them as PNG files in a folder outside its copy of the repository, with the
 * worker's own command (autopilot-browser) or a Playwright script of its own. Once Claude Code
 * is done, the runner uploads them, within the limits below, each to an address the control
 * function signs for that one object, its size and its type. The run's event that says they
 * were saved lists them (RunEvent.shots), and the live run page shows them through short-lived
 * links. The pull request lists them, and links to the run page: the pictures are private, so
 * GitHub could not show them.
 *
 * Browser-safe: it imports nothing.
 */

export const SCREENSHOT_LIMITS = {
  /** The most a run uploads: four pages at the three usual widths. */
  count: 12,
  /** The most one picture may weigh, in bytes. Its address is signed for its size: S3 refuses more. */
  bytes: 5_000_000,
  /** The longest name of a page. */
  page: 60,
  /** The widest and the tallest a picture may be, in pixels. */
  pixels: 30_000,
} as const;

/** The widths a page is shown at when the ticket names none, in CSS pixels: a phone, a tablet, a laptop. */
export const DEFAULT_SCREENSHOT_WIDTHS: readonly number[] = [375, 768, 1440];

/** A page's name: plain characters only, so it reads the same in a pull request, a key and a label. */
export const SCREENSHOT_PAGE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,59}$/;

export interface Screenshot {
  /** Its number in the run, from 1: the object is transcripts/screenshots/<run id>/<n>.png. */
  n: number;
  /** The page, as the file's name says it: "invite-landing" for invite-landing-375.png. */
  page: string;
  /** The width the page was shown at, in CSS pixels: the number its file's name ends with, or else the picture's width. */
  width: number;
  /** The picture's own size, in pixels. */
  imageWidth: number;
  imageHeight: number;
  bytes: number;
}

const whole = (value: unknown, min: number, max: number): value is number =>
  typeof value === "number" && Number.isInteger(value) && value >= min && value <= max;

/**
 * A run's screenshots, when the list is well formed: each number once, in order. Otherwise
 * nothing, and the event stands without them.
 */
export function readScreenshots(value: unknown): Screenshot[] | undefined {
  if (!Array.isArray(value) || value.length === 0 || value.length > SCREENSHOT_LIMITS.count) return undefined;
  const shots: Screenshot[] = [];
  for (const entry of value) {
    if (typeof entry !== "object" || entry === null || Array.isArray(entry)) return undefined;
    const { n, page, width, imageWidth, imageHeight, bytes } = entry as Record<string, unknown>;
    if (!whole(n, 1, SCREENSHOT_LIMITS.count) || shots.some((shot) => shot.n >= n)) return undefined;
    if (typeof page !== "string" || !SCREENSHOT_PAGE.test(page)) return undefined;
    if (!whole(width, 1, SCREENSHOT_LIMITS.pixels)) return undefined;
    if (!whole(imageWidth, 1, SCREENSHOT_LIMITS.pixels) || !whole(imageHeight, 1, SCREENSHOT_LIMITS.pixels)) return undefined;
    if (!whole(bytes, 1, SCREENSHOT_LIMITS.bytes)) return undefined;
    shots.push({ n, page, width, imageWidth, imageHeight, bytes });
  }
  return shots;
}

/** How a screenshot is named for a person: its page and its width. */
export const screenshotLabel = (shot: Pick<Screenshot, "page" | "width">): string => `${shot.page} at ${shot.width} px`;
