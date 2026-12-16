import { brotliDecompressSync, gunzipSync, inflateSync } from "node:zlib";
import { isRecord } from "@autopilot/core";
import type { ListedTool } from "./mcp";
import type { FetchLike } from "./public-fetch";

/**
 * Figma for a run, through Figma's REST API.
 *
 * Figma's own MCP server takes no token: only a sign-in in a browser, from the apps Figma lists.
 * A worker has no browser. Figma's REST API takes a personal access token, so Settings sets
 * Figma up at the API's address, and the gate (mcp.ts) answers Claude Code's MCP requests for
 * it itself, here: one read-only tool, figma_frame, that shows a design.
 *
 * - The token goes to api.figma.com only, in the X-Figma-Token header. The picture Figma draws
 *   is fetched from the address Figma gives for it, without the token, at a public address.
 * - What Claude gets is cleaned of the token, as the gate cleans any server's answer.
 * - Nothing here writes to Figma: every call is a GET.
 */

const API = "https://api.figma.com";
export const FIGMA_TOOL = "figma_frame";
/** The MCP versions this server speaks. It answers with the one asked for when it is among them. */
/** The MCP versions the gate's own servers speak (Figma's, and the session's), and the one they answer with otherwise. */
export const PROTOCOLS = new Set(["2025-11-25", "2025-06-18", "2025-03-26", "2024-11-05"]);
export const PROTOCOL = "2025-06-18";
const CALL_MS = 30_000;
/** The most of Figma's JSON read for one node, and for anything else it is asked. */
const MAX_NODE_BYTES = 40_000_000;
const MAX_SMALL_BYTES = 2_000_000;
/** The largest picture passed on: Claude takes an image of up to 5 MB, and base64 makes it a third larger. */
const MAX_PICTURE_BYTES = 3_500_000;
/** The longest side of a picture, in pixels: Claude sees no more than this of an image. */
const MAX_SIDE = 1568;
const MAX_SCALE = 2;
/** The most layers one answer describes, and the most frames and pages a file's list holds. */
const MAX_NODES = 400;
const MAX_FRAMES_LISTED = 300;
const MAX_PAGES_LISTED = 100;
/**
 * The most an answer's JSON may cost Claude, by tokensOf: Claude Code takes up to 25,000
 * tokens from one tool call, and the picture (about 1,600) and the rest of the answer fit in
 * what is left.
 */
const MAX_TEXT_TOKENS = 20_000;
/** The most paints, gradient stops or effects one layer lists. */
const MAX_PAINTS = 8;
/**
 * A file key no file has: the tool test asks for it to see whether Figma takes the token and
 * its scope when no ticket links a design to try.
 */
const NO_FILE = "0000000000000000000000";
const MAX_TEXT = 1_000;
const MAX_NAME = 200;

/** A file's key, as it is in a figma.com link. */
const FILE_KEY = /^[A-Za-z0-9]{10,128}$/;
/** A node's id, as the API writes it (12:34, I5:6;7:8). A link writes it with "-" for ":". */
const NODE_ID = /^[A-Za-z0-9:;]{1,200}$/;
/** The kinds of figma.com link that name a file. */
const LINK_KINDS = new Set(["file", "design", "proto", "board", "slides", "deck"]);

/** The tool, as Claude Code is told of it. */
export const FIGMA_TOOLS = [
  {
    name: FIGMA_TOOL,
    title: "Figma frame",
    description:
      "Shows a design in Figma, read-only. For a frame or layer: a picture of it, and its layers as JSON (sizes, positions, auto layout, colours, fonts, text, components). Give its figma.com link as the ticket has it, or a fileKey and a nodeId from an earlier answer to look closer at one layer. A link without a node-id lists the file's pages and their frames.",
    inputSchema: {
      type: "object",
      properties: {
        url: { type: "string", description: "A figma.com link to the design, such as https://www.figma.com/design/<key>/<name>?node-id=12-34" },
        fileKey: { type: "string", description: "The file's key, instead of a link." },
        nodeId: { type: "string", description: "A node's id, such as 12:34, with fileKey or to pick another layer of the link's file." },
      },
      additionalProperties: false,
    },
    annotations: { title: "Figma frame", readOnlyHint: true, openWorldHint: true },
  },
] as const;

/** The tools as the tool test reports them. */
export const FIGMA_LISTED: ListedTool[] = FIGMA_TOOLS.map((tool) => ({ name: tool.name, readOnly: true }));

/** What a design link names: a file, and maybe one node in it. */
export interface FigmaTarget {
  fileKey: string;
  nodeId: string | null;
}

/** A node id from a link or an answer: "12-34" and "12:34" are the same. Null when it is not one. */
function nodeIdOf(raw: string): string | null {
  const id = raw.trim().replace(/-/g, ":");
  return NODE_ID.test(id) ? id : null;
}

/**
 * The file and node a figma.com link names. A branch's link names the branch's own file. Null
 * when it is not a link to a Figma file, or its node-id is not one.
 */
export function parseFigmaLink(link: string): FigmaTarget | null {
  let url: URL;
  try {
    url = new URL(link.trim());
  } catch {
    return null;
  }
  if (url.protocol !== "https:" || !/^(?:www\.)?figma\.com$/i.test(url.hostname)) return null;
  const parts = url.pathname.split("/").filter((part) => part !== "");
  const [kind, key, branch, branchKey] = parts;
  if (kind === undefined || key === undefined || !LINK_KINDS.has(kind)) return null;
  const fileKey = branch === "branch" && branchKey !== undefined ? branchKey : key;
  if (!FILE_KEY.test(fileKey)) return null;
  const node = url.searchParams.get("node-id");
  if (node === null || node.trim() === "") return { fileKey, nodeId: null };
  const nodeId = nodeIdOf(node);
  return nodeId === null ? null : { fileKey, nodeId };
}

/** What Claude asked for, or what is wrong with it in words Claude can act on. */
function targetOf(args: unknown): FigmaTarget | { error: string } {
  const given = isRecord(args) ? args : {};
  const node = typeof given.nodeId === "string" && given.nodeId.trim() !== "" ? given.nodeId : null;
  const nodeId = node === null ? null : nodeIdOf(node);
  if (node !== null && nodeId === null) return { error: "nodeId is not a Figma node id, such as 12:34." };
  if (typeof given.url === "string" && given.url.trim() !== "") {
    const linked = parseFigmaLink(given.url);
    if (!linked) {
      return { error: "url is not a link to a Figma file. It should look like https://www.figma.com/design/<key>/<name>?node-id=12-34." };
    }
    return nodeId === null ? linked : { fileKey: linked.fileKey, nodeId };
  }
  if (typeof given.fileKey === "string" && given.fileKey.trim() !== "") {
    const fileKey = given.fileKey.trim();
    if (!FILE_KEY.test(fileKey)) return { error: "fileKey is not a Figma file key: the letters and digits after /design/ in a link." };
    return { fileKey, nodeId };
  }
  return { error: "Give the design's figma.com link as url, or its fileKey and a nodeId." };
}

/** Something Figma would not do, said for the person or for Claude. */
export class FigmaRefused extends Error {
  constructor(
    message: string,
    /** Which: the token itself, a scope it lacks, the file, an answer too large, or anything else. */
    readonly kind: "token" | "scope" | "file" | "large" | "other" = "other",
    /** The status Figma answered with. Null when it did not answer with one. */
    readonly status: number | null = null,
  ) {
    super(message);
  }
}

const TOKEN_REFUSED =
  "Figma refused the token: it is wrong, or it has expired. Make a new personal access token in Figma (Settings, Security) and save it for Figma in Autopilot's Settings.";

/**
 * At least as many as the tokens text costs Claude, whatever the text: its length in UTF-8
 * bytes. Every token stands for one byte or more.
 */
export function tokensOf(text: string): number {
  return Buffer.byteLength(text, "utf8");
}

/** A list cut to MAX_PAINTS, with how many more there were. */
const capped = (list: string[]): string[] =>
  list.length > MAX_PAINTS ? [...list.slice(0, MAX_PAINTS), `${list.length - MAX_PAINTS} more`] : list;

const layers = (count: number, kind = "") => (count === 1 ? `1 ${kind}layer is` : `${count} ${kind}layers are`);
const clip = (text: string, most: number) => (text.length > most ? `${text.slice(0, most - 1)}…` : text);
const oneLine = (text: string) => text.replace(/\s+/g, " ").trim();

/** Figma's own words on an error. It writes them as `err` on some endpoints and `message` on others. */
function saidIn(text: string): string {
  try {
    const parsed: unknown = JSON.parse(text);
    if (isRecord(parsed)) {
      const said = typeof parsed.err === "string" ? parsed.err : typeof parsed.message === "string" ? parsed.message : "";
      return clip(oneLine(said), 200);
    }
  } catch {
    // Not JSON: nothing of it is said.
  }
  return "";
}

/**
 * What Figma's refusal means. Figma answers a token it does not take with 401 or 403, and a
 * file it has not got, or will not show the token's account, with 404. A 403 that names
 * something else (a scope, a plan's limit, a file's permissions) is said in Figma's words.
 */
function refusal(status: number, said: string, retryAfter: string | null): FigmaRefused {
  const refused = (message: string, kind: FigmaRefused["kind"] = "other") => new FigmaRefused(message, kind, status);
  // 401 is the token, whatever words come with it.
  if (status === 401 || /invalid token|missing credentials|token (?:has )?expired|must be passed via/i.test(said)) {
    return refused(TOKEN_REFUSED, "token");
  }
  if (/invalid scope/i.test(said)) return refused(`Figma took the token, but it lacks a scope this needs (${said}).`, "scope");
  if (status === 404) {
    return refused("Figma would not open it (404). The file may not exist, or the token's account cannot see it.", "file");
  }
  if (status === 403) {
    if (said === "" || /^forbidden\.?$/i.test(said)) return refused(TOKEN_REFUSED, "token");
    return refused(`Figma refused it (403: ${said}).`, /permission|access/i.test(said) ? "file" : "other");
  }
  if (status === 429) {
    const seconds = Number.parseInt(retryAfter ?? "", 10);
    const wait = Number.isFinite(seconds) && seconds > 0 ? `in ${Math.min(seconds, 3600)} seconds` : "in a minute";
    return refused(`Figma is limiting requests (429). Try again ${wait}.`);
  }
  if (status >= 500) return refused(`Figma's API failed (${status}).`);
  return refused(`Figma's API refused the request (${status}${said === "" ? "" : `: ${said}`}).`);
}

const timedOut = (error: unknown) => error instanceof Error && (error.name === "TimeoutError" || error.name === "AbortError");

/** A body, read up to `most` bytes and decoded if it came compressed. More than that throws. */
async function bytesOf(response: Response, most: number, what: string): Promise<Buffer> {
  const tooLarge = () => new FigmaRefused(`${what} is larger than Autopilot reads (${most / 1_000_000} MB).`, "large");
  const chunks: Uint8Array[] = [];
  let size = 0;
  if (response.body) {
    const reader = response.body.getReader();
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        size += value.byteLength;
        if (size > most) throw tooLarge();
        chunks.push(value);
      }
    } finally {
      await reader.cancel().catch(() => undefined);
    }
  }
  const raw = Buffer.concat(chunks);
  const coding = (response.headers.get("content-encoding") ?? "identity").trim().toLowerCase();
  try {
    if (coding === "gzip" || coding === "x-gzip") return gunzipSync(raw, { maxOutputLength: most });
    if (coding === "deflate") return inflateSync(raw, { maxOutputLength: most });
    if (coding === "br") return brotliDecompressSync(raw, { maxOutputLength: most });
  } catch {
    throw tooLarge();
  }
  if (coding !== "identity" && coding !== "") throw new FigmaRefused(`${what} came in an encoding Autopilot does not read.`);
  return raw;
}

/** One GET of Figma's API, with the token. The JSON it answers, or what went wrong. */
async function api(
  path: string,
  token: string,
  fetchImpl: FetchLike,
  most: number,
  timeoutMs = CALL_MS,
): Promise<Record<string, unknown>> {
  let response: Response;
  try {
    // Only ever to Figma's API: the token goes nowhere else.
    response = await fetchImpl(`${API}${path}`, {
      method: "GET",
      headers: { "x-figma-token": token, accept: "application/json", "accept-encoding": "identity" },
      redirect: "error",
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (error) {
    throw new FigmaRefused(
      timedOut(error) ? `Figma's API did not answer within ${Math.round(timeoutMs / 1000)} seconds.` : "Figma's API could not be reached.",
    );
  }
  if (!response.ok) {
    const text = (await bytesOf(response, MAX_SMALL_BYTES, "Figma's answer").catch(() => Buffer.alloc(0))).toString("utf8");
    throw refusal(response.status, saidIn(text), response.headers.get("retry-after"));
  }
  const text = (await bytesOf(response, most, "Figma's answer")).toString("utf8");
  try {
    const parsed: unknown = JSON.parse(text);
    if (isRecord(parsed)) return parsed;
  } catch {
    // Said below.
  }
  throw new FigmaRefused("Figma's API answered with something that is not JSON.");
}

/** A node's box: where it is and how large, in the file's coordinates. Null when it has none. */
function boxOf(node: Record<string, unknown>): { x: number; y: number; width: number; height: number } | null {
  const box = node.absoluteBoundingBox;
  if (!isRecord(box)) return null;
  const { x, y, width, height } = box;
  if (typeof x !== "number" || typeof y !== "number" || typeof width !== "number" || typeof height !== "number") return null;
  return { x, y, width, height };
}

const round = (value: number) => Math.round(value * 10) / 10;
const byte = (value: unknown) =>
  Math.round(Math.min(1, Math.max(0, typeof value === "number" ? value : 0)) * 255)
    .toString(16)
    .padStart(2, "0");

/** A colour as hex, #RRGGBB, with its alpha (#RRGGBBAA) when it is not opaque. */
function hexOf(color: unknown, opacity = 1): string | null {
  if (!isRecord(color)) return null;
  const alpha = (typeof color.a === "number" ? color.a : 1) * opacity;
  return `#${byte(color.r)}${byte(color.g)}${byte(color.b)}${alpha < 0.995 ? byte(alpha) : ""}`.toUpperCase();
}

/** The paints of a fill or a stroke that show, in short: a hex colour, a gradient's stops, or "image". */
function paintsOf(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  const out: string[] = [];
  for (const paint of value) {
    if (!isRecord(paint) || paint.visible === false) continue;
    const opacity = typeof paint.opacity === "number" ? paint.opacity : 1;
    if (paint.type === "SOLID") {
      const hex = hexOf(paint.color, opacity);
      if (hex) out.push(hex);
    } else if (typeof paint.type === "string" && paint.type.startsWith("GRADIENT_")) {
      const stops = Array.isArray(paint.gradientStops)
        ? paint.gradientStops.map((stop) => (isRecord(stop) ? hexOf(stop.color, opacity) : null)).filter((hex) => hex !== null)
        : [];
      out.push(`${paint.type.slice("GRADIENT_".length).toLowerCase()} gradient(${capped(stops).join(", ")})`);
    } else if (paint.type === "IMAGE") out.push("image");
    else if (typeof paint.type === "string") out.push(clip(paint.type.toLowerCase(), 40));
  }
  return capped(out);
}

function effectsOf(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  const out: string[] = [];
  for (const effect of value) {
    if (!isRecord(effect) || effect.visible === false || typeof effect.type !== "string") continue;
    const radius = typeof effect.radius === "number" ? round(effect.radius) : 0;
    if (effect.type === "DROP_SHADOW" || effect.type === "INNER_SHADOW") {
      const offset = isRecord(effect.offset) ? effect.offset : {};
      const x = typeof offset.x === "number" ? round(offset.x) : 0;
      const y = typeof offset.y === "number" ? round(offset.y) : 0;
      const spread = typeof effect.spread === "number" && effect.spread !== 0 ? ` ${round(effect.spread)}` : "";
      out.push(`${effect.type === "INNER_SHADOW" ? "inner " : ""}shadow ${x} ${y} ${radius}${spread} ${hexOf(effect.color) ?? ""}`.trim());
    } else out.push(`${clip(effect.type.toLowerCase().replace("_", " "), 40)} ${radius}`);
  }
  return capped(out);
}

const AXIS: Readonly<Record<string, string>> = { HORIZONTAL: "row", VERTICAL: "column", GRID: "grid" };

/** Auto layout, in short. Null for a node without it. */
function layoutOf(node: Record<string, unknown>): Record<string, unknown> | null {
  const mode = typeof node.layoutMode === "string" ? AXIS[node.layoutMode] : undefined;
  if (mode === undefined) return null;
  const num = (key: string) => (typeof node[key] === "number" ? round(node[key]) : 0);
  const padding = [num("paddingTop"), num("paddingRight"), num("paddingBottom"), num("paddingLeft")];
  return {
    mode,
    ...(num("itemSpacing") !== 0 ? { gap: num("itemSpacing") } : {}),
    ...(padding.some((side) => side !== 0) ? { padding } : {}),
    ...(typeof node.primaryAxisAlignItems === "string" && node.primaryAxisAlignItems !== "MIN" ? { main: node.primaryAxisAlignItems.toLowerCase() } : {}),
    ...(typeof node.counterAxisAlignItems === "string" && node.counterAxisAlignItems !== "MIN" ? { cross: node.counterAxisAlignItems.toLowerCase() } : {}),
    ...(node.layoutWrap === "WRAP" ? { wrap: true } : {}),
  };
}

function fontOf(style: unknown): Record<string, unknown> | null {
  if (!isRecord(style)) return null;
  const font: Record<string, unknown> = {};
  if (typeof style.fontFamily === "string") font.family = style.fontFamily;
  if (typeof style.fontWeight === "number") font.weight = style.fontWeight;
  if (typeof style.fontSize === "number") font.size = round(style.fontSize);
  if (typeof style.lineHeightPx === "number") font.lineHeight = round(style.lineHeightPx);
  if (typeof style.letterSpacing === "number" && style.letterSpacing !== 0) font.letterSpacing = round(style.letterSpacing);
  if (typeof style.textAlignHorizontal === "string" && style.textAlignHorizontal !== "LEFT") font.align = style.textAlignHorizontal.toLowerCase();
  if (typeof style.textCase === "string" && style.textCase !== "ORIGINAL") font.case = style.textCase.toLowerCase();
  if (typeof style.textDecoration === "string" && style.textDecoration !== "NONE") font.decoration = style.textDecoration.toLowerCase();
  if (style.italic === true) font.italic = true;
  return Object.keys(font).length === 0 ? null : font;
}

/** How a layer sizes in its parent's auto layout, when not fixed both ways. */
function sizingOf(node: Record<string, unknown>): string | null {
  const across = typeof node.layoutSizingHorizontal === "string" ? node.layoutSizingHorizontal.toLowerCase() : "fixed";
  const down = typeof node.layoutSizingVertical === "string" ? node.layoutSizingVertical.toLowerCase() : "fixed";
  return across === "fixed" && down === "fixed" ? null : `${across} ${down}`;
}

interface Budget {
  left: number;
  hidden: number;
  /** Layers not described because the budget ran out, under a layer that was. */
  unshown: number;
}

/**
 * A layer and the layers in it, in short, as long as the budget lasts. Hidden layers are left
 * out. Positions are from the top left corner of the node asked for.
 */
function slim(
  node: Record<string, unknown>,
  origin: { x: number; y: number } | null,
  components: Record<string, unknown>,
  budget: Budget,
): Record<string, unknown> {
  budget.left -= 1;
  const out: Record<string, unknown> = {
    id: typeof node.id === "string" ? node.id : "",
    name: clip(typeof node.name === "string" ? node.name : "", MAX_NAME),
    type: typeof node.type === "string" ? node.type : "",
  };
  const box = boxOf(node);
  if (box) {
    if (origin) Object.assign(out, { x: round(box.x - origin.x), y: round(box.y - origin.y) });
    Object.assign(out, { w: round(box.width), h: round(box.height) });
  }
  if (node.type === "INSTANCE" && typeof node.componentId === "string") {
    const component = components[node.componentId];
    if (isRecord(component) && typeof component.name === "string") out.component = clip(component.name, MAX_NAME);
  }
  const layout = layoutOf(node);
  if (layout) out.layout = layout;
  const sizing = sizingOf(node);
  if (sizing) out.sizing = sizing;
  const fills = paintsOf(node.fills);
  if (fills.length === 1) out.fill = fills[0];
  else if (fills.length > 1) out.fills = fills;
  const strokes = paintsOf(node.strokes);
  if (strokes.length > 0) {
    const weight = typeof node.strokeWeight === "number" ? `${round(node.strokeWeight)} ` : "";
    out.stroke = `${weight}${strokes.join(", ")}`;
  }
  if (typeof node.cornerRadius === "number" && node.cornerRadius !== 0) out.radius = round(node.cornerRadius);
  else if (Array.isArray(node.rectangleCornerRadii)) {
    out.radius = node.rectangleCornerRadii.slice(0, 4).map((r) => (typeof r === "number" ? round(r) : 0));
  }
  if (typeof node.opacity === "number" && node.opacity < 1) out.opacity = round(node.opacity * 100) / 100;
  const effects = effectsOf(node.effects);
  if (effects.length > 0) out.effects = effects;
  if (node.type === "TEXT") {
    if (typeof node.characters === "string") out.text = clip(node.characters, MAX_TEXT);
    const font = fontOf(node.style);
    if (font) out.font = font;
  }
  // The parts of a boolean shape are one shape.
  const children = node.type === "BOOLEAN_OPERATION" || !Array.isArray(node.children) ? [] : node.children;
  const shown: Record<string, unknown>[] = [];
  let unshown = 0;
  for (const child of children) {
    if (!isRecord(child)) continue;
    if (child.visible === false) {
      budget.hidden += 1;
      continue;
    }
    if (budget.left <= 0) {
      unshown += 1;
      continue;
    }
    shown.push(slim(child, origin, components, budget));
  }
  if (shown.length > 0) out.children = shown;
  if (unshown > 0) {
    out.more = unshown;
    budget.unshown += unshown;
  }
  return out;
}

/**
 * The layers as JSON within MAX_TEXT_TOKENS: fewer of them when they do not fit. JSON is never
 * cut: a node too large to describe even alone is given as what it is, and how many layers it holds.
 */
function layersJson(root: Record<string, unknown>, components: Record<string, unknown>): { json: string; budget: Budget } {
  const origin = boxOf(root);
  for (let most = MAX_NODES; most >= 1; most = Math.floor(most / 2)) {
    const budget: Budget = { left: most, hidden: 0, unshown: 0 };
    const json = JSON.stringify(slim(root, origin, components, budget));
    if (tokensOf(json) <= MAX_TEXT_TOKENS) return { json, budget };
  }
  const inside = Array.isArray(root.children) ? root.children.length : 0;
  const bare = {
    id: typeof root.id === "string" ? clip(root.id, MAX_NAME) : "",
    name: clip(typeof root.name === "string" ? root.name : "", 60),
    type: typeof root.type === "string" ? clip(root.type, 40) : "",
    ...(inside > 0 ? { more: inside } : {}),
  };
  return { json: JSON.stringify(bare), budget: { left: 0, hidden: 0, unshown: inside } };
}

/** The scale for a picture whose longest side is at most MAX_SIDE pixels. */
export function scaleFor(box: { width: number; height: number }): number {
  const side = Math.max(box.width, box.height, 1);
  return Math.max(0.01, Math.floor(Math.min(MAX_SCALE, MAX_SIDE / side) * 100) / 100);
}

const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

type Content = { type: "text"; text: string } | { type: "image"; data: string; mimeType: "image/png" };
export interface ToolResult {
  content: Content[];
  isError?: boolean;
}

const failure = (text: string): ToolResult => ({ content: [{ type: "text", text }], isError: true });

/** What a call needs: the token, how to reach Figma, and how to clean text of the token. */
export interface FigmaCall {
  token: string;
  fetchImpl: FetchLike;
  clean(text: string): string;
}

/** A picture of a node, and the scale it was drawn at: half as large again when it was too large. */
async function picture(fileKey: string, nodeId: string, scale: number, call: FigmaCall): Promise<{ drawn: Content; scale: number }> {
  try {
    return { drawn: await drawing(fileKey, nodeId, scale, call), scale };
  } catch (error) {
    const half = Math.floor(scale * 50) / 100;
    if (!(error instanceof FigmaRefused) || error.kind !== "large" || half < 0.01) throw error;
    return { drawn: await drawing(fileKey, nodeId, half, call), scale: half };
  }
}

/** A picture of a node, drawn by Figma. Fetched from where Figma puts it, without the token. */
async function drawing(fileKey: string, nodeId: string, scale: number, call: FigmaCall): Promise<Content> {
  const drawn = await api(
    `/v1/images/${fileKey}?ids=${encodeURIComponent(nodeId)}&format=png&scale=${scale}`,
    call.token,
    call.fetchImpl,
    MAX_SMALL_BYTES,
  );
  if (typeof drawn.err === "string" && drawn.err !== "") throw new FigmaRefused(`Figma could not draw it: ${clip(oneLine(drawn.err), 200)}`);
  const link = isRecord(drawn.images) ? drawn.images[nodeId] : undefined;
  if (typeof link !== "string") throw new FigmaRefused("Figma drew nothing for it: it may be hidden or empty.");
  let url: URL;
  try {
    url = new URL(link);
  } catch {
    throw new FigmaRefused("Figma gave no address for the picture.");
  }
  if (url.protocol !== "https:") throw new FigmaRefused("Figma's picture is not at an https address.");
  let response: Response;
  try {
    // No token: it is for Figma's API alone.
    response = await call.fetchImpl(url.href, {
      method: "GET",
      headers: { accept: "image/png", "accept-encoding": "identity" },
      redirect: "error",
      signal: AbortSignal.timeout(CALL_MS),
    });
  } catch (error) {
    throw new FigmaRefused(timedOut(error) ? "Figma's picture did not come within 30 seconds." : "Figma's picture could not be fetched.");
  }
  if (!response.ok) {
    await response.body?.cancel().catch(() => undefined);
    throw new FigmaRefused(`Figma's picture could not be fetched (${response.status}).`);
  }
  const bytes = await bytesOf(response, MAX_PICTURE_BYTES, "Figma's picture");
  if (bytes.length < PNG.length || !bytes.subarray(0, PNG.length).equals(PNG)) throw new FigmaRefused("Figma's picture is not a PNG.");
  return { type: "image", data: bytes.toString("base64"), mimeType: "image/png" };
}

/** One node: what it is, its layers as JSON, and a picture of it. */
async function frame(fileKey: string, nodeId: string, call: FigmaCall): Promise<ToolResult> {
  const answer = await api(`/v1/files/${fileKey}/nodes?ids=${encodeURIComponent(nodeId)}`, call.token, call.fetchImpl, MAX_NODE_BYTES);
  const entry = isRecord(answer.nodes) ? answer.nodes[nodeId] : undefined;
  if (!isRecord(entry) || !isRecord(entry.document)) {
    return failure(`The file has no node ${nodeId}: it may have been deleted. Call ${FIGMA_TOOL} with the file's link and no node-id to list its frames.`);
  }
  const root = entry.document;
  const { json, budget } = layersJson(root, isRecord(entry.components) ? entry.components : {});
  const box = boxOf(root);
  let drawn: Content | null = null;
  let pictureNote: string;
  if (box && box.width > 0 && box.height > 0) {
    try {
      const made = await picture(fileKey, nodeId, scaleFor(box), call);
      drawn = made.drawn;
      pictureNote = `A picture of it follows, drawn at ${made.scale}x.`;
    } catch (error) {
      pictureNote = `No picture: ${error instanceof FigmaRefused ? error.message : "Figma could not draw it."}`;
    }
  } else pictureNote = "No picture: it has no size.";
  const name = typeof root.name === "string" ? clip(root.name, MAX_NAME) : "";
  const type = typeof root.type === "string" ? root.type : "node";
  const file = typeof answer.name === "string" ? clip(answer.name, MAX_NAME) : fileKey;
  const notes = [
    budget.unshown > 0
      ? `${layers(budget.unshown)} not described (counted as "more"): call ${FIGMA_TOOL} with fileKey ${fileKey} and a layer's id to see inside it.`
      : "",
    budget.hidden > 0 ? `${layers(budget.hidden, "hidden ")} left out.` : "",
  ].filter((note) => note !== "");
  const text = [
    `Figma file "${file}" (key ${fileKey}), node ${nodeId}: "${name}", ${type}${box ? `, ${round(box.width)} × ${round(box.height)}` : ""}. ${pictureNote}`,
    `Its layers as JSON. x and y are pixels from its top left corner; colours are hex; "sizing" is how a layer sizes in its parent's auto layout, across then down.${notes.length > 0 ? ` ${notes.join(" ")}` : ""}`,
    json,
  ].join("\n\n");
  return { content: [{ type: "text", text: call.clean(text) }, ...(drawn ? [drawn] : [])] };
}

/** A file's pages and the frames at the top of each, to pick from. */
async function outline(fileKey: string, call: FigmaCall): Promise<ToolResult> {
  const file = await api(`/v1/files/${fileKey}?depth=2`, call.token, call.fetchImpl, MAX_NODE_BYTES);
  const pages = (isRecord(file.document) && Array.isArray(file.document.children) ? file.document.children : []).filter(isRecord);
  // Fewer frames and pages until the list fits: a list of one frame always does.
  let listing = framesOf(pages, MAX_FRAMES_LISTED);
  for (let most = MAX_FRAMES_LISTED; tokensOf(listing.json) > MAX_TEXT_TOKENS && most > 1; ) {
    most = Math.floor(most / 2);
    listing = framesOf(pages, most);
  }
  const name = typeof file.name === "string" ? clip(file.name, MAX_NAME) : fileKey;
  const left = [
    listing.unlisted > 0 ? `${listing.unlisted} more frames are not listed.` : "",
    listing.pagesLeft > 0 ? `${listing.pagesLeft} more pages are not listed.` : "",
  ].filter((note) => note !== "");
  const text = [
    `Figma file "${name}" (key ${fileKey}): its pages, and the frames at the top of each. Call ${FIGMA_TOOL} with fileKey ${fileKey} and a frame's id to see it.${left.length > 0 ? ` ${left.join(" ")}` : ""}`,
    listing.json,
  ].join("\n\n");
  return { content: [{ type: "text", text: call.clean(text) }] };
}

/** Up to `most` frames, from up to `most` pages (at most MAX_PAGES_LISTED), as JSON. */
function framesOf(pages: readonly Record<string, unknown>[], most: number): { json: string; unlisted: number; pagesLeft: number } {
  const shownPages = pages.slice(0, Math.min(MAX_PAGES_LISTED, most));
  let listed = 0;
  let unlisted = 0;
  const out = shownPages.map((page) => {
    const frames: Record<string, unknown>[] = [];
    for (const child of Array.isArray(page.children) ? page.children : []) {
      if (!isRecord(child) || child.visible === false) continue;
      if (listed >= most) {
        unlisted += 1;
        continue;
      }
      listed += 1;
      const box = boxOf(child);
      frames.push({
        id: typeof child.id === "string" ? clip(child.id, MAX_NAME) : "",
        name: clip(typeof child.name === "string" ? child.name : "", MAX_NAME),
        type: typeof child.type === "string" ? clip(child.type, 40) : "",
        ...(box ? { w: round(box.width), h: round(box.height) } : {}),
      });
    }
    return {
      page: clip(typeof page.name === "string" ? page.name : "", MAX_NAME),
      id: typeof page.id === "string" ? clip(page.id, MAX_NAME) : "",
      frames,
    };
  });
  return { json: JSON.stringify(out), unlisted, pagesLeft: pages.length - shownPages.length };
}

/** The tool: what Claude asked for, read from Figma. Anything that goes wrong is said to Claude. */
export async function figmaFrame(args: unknown, call: FigmaCall): Promise<ToolResult> {
  const target = targetOf(args);
  if ("error" in target) return failure(target.error);
  try {
    return target.nodeId === null ? await outline(target.fileKey, call) : await frame(target.fileKey, target.nodeId, call);
  } catch (error) {
    return failure(call.clean(error instanceof FigmaRefused ? error.message : "Figma could not be read."));
  }
}

const NO_TOKEN = "This run has no Figma token, so Figma cannot be read. Say so in your result if the ticket's design matters.";

/** A JSON-RPC error that answers no request in particular: the message was not one. */
export const rpcError = (code: number, text: string) => ({ jsonrpc: "2.0", id: null, error: { code, message: text } });
export const INVALID = rpcError(-32600, "Invalid Request: not a JSON-RPC 2.0 request, notification or response.");

/**
 * What a message from Claude Code is: a request, which gets an answer; a notification or an
 * answer to the server, which get none; or not a JSON-RPC message, which gets an error.
 */
export function kindOf(
  message: unknown,
): { kind: "request"; id: string | number; method: string; params: unknown } | { kind: "silent" } | { kind: "invalid" } {
  if (!isRecord(message) || message.jsonrpc !== "2.0") return { kind: "invalid" };
  // MCP's ids are strings or numbers: never null.
  const { id } = message;
  const goodId = typeof id === "string" || (typeof id === "number" && Number.isFinite(id));
  if (typeof message.method === "string") {
    // Params, when there are any, are an object or a list.
    if ("params" in message && !isRecord(message.params) && !Array.isArray(message.params)) return { kind: "invalid" };
    if (!("id" in message)) return { kind: "silent" };
    return goodId ? { kind: "request", id, method: message.method, params: message.params } : { kind: "invalid" };
  }
  if ("method" in message || !goodId) return { kind: "invalid" };
  // An answer to the server: exactly one of a result and an error, which has a code and words.
  const { error } = message;
  const answered = "result" in message;
  const failed = isRecord(error) && Number.isInteger(error.code) && typeof error.message === "string";
  return answered !== ("error" in message) && (answered || failed) ? { kind: "silent" } : { kind: "invalid" };
}

/**
 * The answer to one JSON-RPC message from Claude Code, as an MCP server would give it. Null for
 * what needs none: a notification, or Claude Code's answer to something. A message that is not
 * JSON-RPC gets an Invalid Request error.
 */
export async function figmaAnswer(message: unknown, call: FigmaCall | null): Promise<Record<string, unknown> | null> {
  const seen = kindOf(message);
  if (seen.kind === "silent") return null;
  if (seen.kind === "invalid") return INVALID;
  const { id } = seen;
  const ok = (result: unknown) => ({ jsonrpc: "2.0", id, result });
  const fail = (code: number, text: string) => ({ jsonrpc: "2.0", id, error: { code, message: text } });
  switch (seen.method) {
    case "initialize": {
      const asked = isRecord(seen.params) ? seen.params.protocolVersion : undefined;
      return ok({
        protocolVersion: typeof asked === "string" && PROTOCOLS.has(asked) ? asked : PROTOCOL,
        capabilities: { tools: {} },
        serverInfo: { name: "autopilot-figma", title: "Figma", version: "1" },
        instructions: `Reads designs from Figma's API, read-only. Use ${FIGMA_TOOL} with a ticket's figma.com link to see the design it points to.`,
      });
    }
    case "ping":
      return ok({});
    case "tools/list":
      return ok({ tools: FIGMA_TOOLS });
    case "tools/call": {
      const params = isRecord(seen.params) ? seen.params : {};
      if (params.name !== FIGMA_TOOL) return fail(-32602, `There is no tool named ${clip(String(params.name), 60)}.`);
      return ok(call === null ? failure(NO_TOKEN) : await figmaFrame(params.arguments, call));
    }
    default:
      return fail(-32601, `This server does not do ${clip(seen.method, 60)}.`);
  }
}

/** A design to try the token on in the tool test: one an open ticket links. */
export interface DesignToTry {
  url: string;
  /** The ticket that links it, such as ENG-123. */
  ticket: string;
}

/**
 * The tool test for Figma: the token tried on a design an open ticket links, which is what a
 * run reads. With none, on a file no one has: Figma refuses a token it does not take, or one
 * without the scope to read files, before it looks for the file, so a 404 means it took both.
 */
export async function testFigma(
  token: string | null,
  options: { fetchImpl: FetchLike; timeoutMs: number; design: DesignToTry | null },
): Promise<{ ok: true; detail: string } | { ok: false; detail: string }> {
  if (token === null) {
    return { ok: false, detail: "Figma's API needs a personal access token. Edit the server, give it one, and test again." };
  }
  const target = options.design === null ? null : parseFigmaLink(options.design.url);
  const timeoutMs = Math.min(CALL_MS, options.timeoutMs);
  const tool = `Claude may use ${FIGMA_TOOL}, which only reads.`;
  if (target !== null && options.design !== null) {
    const { ticket } = options.design;
    const path =
      target.nodeId === null
        ? `/v1/files/${target.fileKey}?depth=1`
        : `/v1/files/${target.fileKey}/nodes?ids=${encodeURIComponent(target.nodeId)}&depth=1`;
    try {
      await api(path, token, options.fetchImpl, MAX_NODE_BYTES, timeoutMs);
      return { ok: true, detail: `Figma's API took the token and opened the design ${ticket} links. ${tool}` };
    } catch (caught) {
      const error = caught instanceof FigmaRefused ? caught : new FigmaRefused("Figma's API could not be reached.");
      if (error.kind === "scope") {
        return { ok: false, detail: `${error.message} Make a token with File content set to read-only, and save it here.` };
      }
      if (error.kind === "file") return { ok: false, detail: `The design ${ticket} links could not be opened. ${error.message}` };
      return { ok: false, detail: error.message };
    }
  }
  try {
    await api(`/v1/files/${NO_FILE}?depth=1`, token, options.fetchImpl, MAX_SMALL_BYTES, timeoutMs);
  } catch (caught) {
    const error = caught instanceof FigmaRefused ? caught : new FigmaRefused("Figma's API could not be reached.");
    if (error.kind === "scope") {
      return { ok: false, detail: `${error.message} Make a token with File content set to read-only, and save it here.` };
    }
    // Only "not there", as it should not be, says the token and its scope were taken. A file
    // read (200) would say so too.
    if (error.status !== 404) return { ok: false, detail: error.message };
  }
  return {
    ok: true,
    detail: `Figma's API took the token. No open ticket links a design yet, so it has not opened one. ${tool}`,
  };
}
