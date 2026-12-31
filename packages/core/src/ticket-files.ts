/**
 * A ticket's pictures and files, as a coding run is given them (docs/how-it-works.md, "A ticket's
 * pictures and files"). A picture pasted into a ticket's text, a file linked from it, and a file
 * attached to the ticket live at Linear's uploads host, which answers only with Linear's key. The
 * worker holds no such key, on purpose. So the control function, which does, asks Linear for the
 * ticket with addresses signed for a few minutes (`public-file-urls-expire-in`), and hands those to
 * the worker's runner, which downloads them into a read-only folder Claude Code reads. A signed
 * address is a secret of the runner's: never in a prompt, a tool's answer, a step or the log.
 *
 * Other links (a pull request, a Figma file, a web page) are links, not files, and stay as the text
 * has them. Comments are not read for files.
 */

/** Linear's host for what people upload to a ticket. The only host a ticket's file is fetched from. */
export const UPLOADS_HOST = "uploads.linear.app";

const MB = 1024 * 1024;

export const TICKET_FILE_LIMITS = {
  /** Files handed for one ticket; the rest are named as left out. */
  perTicket: 40,
  /** One file, downloaded. */
  fileBytes: 25 * MB,
  /** One ticket's files, downloaded. */
  ticketBytes: 100 * MB,
  /** The longest one download may take. */
  fileMs: 60_000,
  /** Other tickets whose files one run may fetch, through the lookup. */
  otherTickets: 5,
  /** Tickets' files on disk in one run, downloaded and unpacked. */
  runBytes: 300 * MB,
  /** An archive's files and folders, at most: every folder unpacking would make, those its paths only imply too. */
  archiveEntries: 2_000,
  /** An archive's entries, unpacked, at most. */
  archiveBytes: 200 * MB,
  /** How long Linear's signed addresses last, in seconds: the runner downloads them at once. */
  expiresInSeconds: 600,
} as const;

export type TicketFileKind = "picture" | "file";
/** Where a file was found: the ticket's text, or its attachments. */
export type TicketFileFrom = "text" | "attachment";

/** One of a ticket's files: its name as the text or the attachment calls it, its kind, and where it is. */
export interface TicketFileSeen {
  name: string;
  kind: TicketFileKind;
  from: TicketFileFrom;
}

/** One file as the control function hands it to the runner: with its signed address, a secret. */
export interface TicketFile extends TicketFileSeen {
  url: string;
}

/** POST /runs/files's answer: the ticket's files, the most a ticket hands and the names of the rest; or why not, in words Claude can act on. */
export type TicketFilesAnswer = { key: string; files: TicketFile[]; left: string[] } | { refused: string };

/** POST /runs/files's body: another ticket's key, or nothing for the run's own. */
export interface TicketFilesAsk {
  ticket?: string;
}

/** Whether an address is one of Linear's uploads: https, the uploads host itself, no port, no credentials. */
export function isUploadsUrl(value: string): boolean {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return false;
  }
  return url.protocol === "https:" && url.hostname === UPLOADS_HOST && url.port === "" && url.username === "" && url.password === "";
}

/** The extensions of a picture Claude Code can open and look at. */
const PICTURE = /\.(png|jpe?g|gif|webp)$/i;

/** Whether a name is a picture's, by its extension. */
export const isPictureName = (name: string): boolean => PICTURE.test(name);

/** The longest name kept, in characters. */
const NAME_CHARS = 200;

/** A name as the text or the attachment gives it: one line, trimmed, cut. Empty when it says nothing. */
function nameOf(text: string): string {
  const flat = text.replace(/[\u0000-\u001f\u007f]+/g, " ").replace(/\s+/g, " ").trim();
  return flat.length > NAME_CHARS ? flat.slice(0, NAME_CHARS).trimEnd() : flat;
}

/** The last part of an address's path, decoded: a name when nothing else gives one. */
function lastPart(url: string): string {
  try {
    const part = new URL(url).pathname.split("/").filter(Boolean).pop() ?? "";
    return nameOf(decodeURIComponent(part));
  } catch {
    return "";
  }
}

/** An address without its query: one file, however it was signed. */
const fileOf = (url: string): string => url.split(/[?#]/, 1)[0] ?? url;

/**
 * Markdown's picture and link: `![alt](address "title")` and `[text](address)`, with the address in
 * angle brackets or not. The text in brackets holds no bracket and no line break.
 */
const MARKDOWN = /(!?)\[([^\]\n]{0,500})\]\(\s*<?(https?:\/\/[^\s)>]+)>?(?:\s+(?:"[^"\n]*"|'[^'\n]*'))?\s*\)/g;
/** An address on its own: an autolink, a bare address, or one in HTML. */
const BARE = /https:\/\/uploads\.linear\.app\/[^\s)\]>"'<`]+/g;

/**
 * The ticket's files, in the order its text has them and then its attachments': every picture and
 * every file link in the text whose address is on Linear's uploads host, and every attachment there.
 * Each once, by its address without the query. Other links and attachments are not files.
 */
export function ticketFilesOf(description: string, attachments: readonly { title?: string | null; url?: string | null }[]): TicketFile[] {
  const found: { at: number; file: TicketFile }[] = [];
  const spans: [number, number][] = [];
  for (const match of description.matchAll(MARKDOWN)) {
    const [whole, bang, text = "", url = ""] = match;
    const at = match.index ?? 0;
    spans.push([at, at + whole.length]);
    if (!isUploadsUrl(url)) continue;
    const picture = bang === "!";
    const name = nameOf(text) || lastPart(url);
    found.push({ at, file: { name, kind: picture || isPictureName(name) ? "picture" : "file", from: "text", url } });
  }
  for (const match of description.matchAll(BARE)) {
    const at = match.index ?? 0;
    if (spans.some(([from, to]) => at >= from && at < to)) continue;
    const url = match[0].replace(/[.,;:!?]+$/, "");
    if (!isUploadsUrl(url)) continue;
    const name = lastPart(url);
    found.push({ at, file: { name, kind: isPictureName(name) ? "picture" : "file", from: "text", url } });
  }
  found.sort((a, b) => a.at - b.at);
  const files: TicketFile[] = [];
  const seen = new Set<string>();
  const add = (file: TicketFile) => {
    const id = fileOf(file.url);
    if (seen.has(id)) return;
    seen.add(id);
    files.push({ ...file, name: file.name || (file.kind === "picture" ? "picture" : "file") });
  };
  for (const one of found) add(one.file);
  for (const attachment of attachments) {
    const url = typeof attachment.url === "string" ? attachment.url : "";
    if (!isUploadsUrl(url)) continue;
    const name = nameOf(attachment.title ?? "") || lastPart(url);
    add({ name, kind: isPictureName(name) ? "picture" : "file", from: "attachment", url });
  }
  return files;
}

/** The files as a card or a step names them: without their addresses. */
export const seenOf = (files: readonly TicketFileSeen[]): TicketFileSeen[] => files.map(({ name, kind, from }) => ({ name, kind, from }));

/** "9 pictures and 1 file", "1 picture", "2 files". */
export function countWords(pictures: number, files: number): string {
  const part = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;
  if (pictures > 0 && files > 0) return `${part(pictures, "picture", "pictures")} and ${part(files, "file", "files")}`;
  if (pictures > 0) return part(pictures, "picture", "pictures");
  return part(files, "file", "files");
}

/** A size as a person reads it: "214 KB", "4.2 MB". */
export function sizeWords(bytes: number): string {
  if (bytes < 1024 * 1024) return `${Math.max(1, Math.round(bytes / 1024))} KB`;
  const mb = bytes / (1024 * 1024);
  return `${mb < 10 ? mb.toFixed(1) : Math.round(mb)} MB`;
}

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);

/** POST /runs/files's answer as the worker reads it: what does not read is left out; only an address on the uploads host is kept. Throws when it is neither a list nor a refusal. */
export function readTicketFilesAnswer(value: unknown): TicketFilesAnswer {
  if (isRecord(value) && typeof value.refused === "string") return { refused: value.refused.slice(0, 1_000) };
  if (!isRecord(value) || typeof value.key !== "string" || !Array.isArray(value.files)) throw new Error("The control function's answer for a ticket's files does not read");
  const files: TicketFile[] = [];
  for (const one of value.files.slice(0, TICKET_FILE_LIMITS.perTicket)) {
    if (!isRecord(one) || typeof one.name !== "string" || typeof one.url !== "string" || !isUploadsUrl(one.url)) continue;
    const kind = one.kind === "picture" ? "picture" : "file";
    const from = one.from === "attachment" ? "attachment" : "text";
    files.push({ name: nameOf(one.name) || kind, kind, from, url: one.url });
  }
  const left = Array.isArray(value.left) ? value.left.filter((one): one is string => typeof one === "string").map(nameOf).slice(0, 200) : [];
  return { key: value.key.slice(0, 20), files, left };
}
