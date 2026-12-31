import { randomBytes } from "node:crypto";
import { mkdir, rename, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { crc32, inflateRawSync } from "node:zlib";

/**
 * A `.zip` archive of a ticket's, unpacked for Claude to read (ticket-files.ts), with Node's own
 * zlib and nothing else. Every entry is checked from the archive's central directory before
 * anything is written: no absolute path, no `..`, no link, nothing but plain files and folders,
 * no entry named twice or both a file and a folder, no encryption, only stored or deflated data,
 * no two entries on the same bytes of the archive, at most `entries` files and folders (every
 * folder unpacking would make, those a path only implies too) and `bytes` bytes unpacked. An
 * archive that breaks a rule is not unpacked, and the answer says which rule, in words.
 *
 * Then each file is inflated no larger than the size its entry gives and checked against its CRC,
 * into a folder of its own that only becomes the archive's folder when every entry is in it: an
 * entry whose data is not what the directory says leaves nothing behind. An archive inside the
 * archive stays packed: it is one more file. ZIP64 and archives split across files are not read.
 */

/** One entry, as the central directory gives it, checked. */
export interface ZipEntry {
  /** Its path in the archive, with `/` between its parts. */
  path: string;
  folder: boolean;
  method: 0 | 8;
  compressed: number;
  size: number;
  crc: number;
  /** Where its data starts in the archive. */
  data: number;
}

export interface ZipLimits {
  entries: number;
  bytes: number;
}

export type ZipRead = { entries: ZipEntry[]; files: number; bytes: number } | { refused: string };

const EOCD = 0x06054b50;
const ZIP64_LOCATOR = 0x07064b50;
const CENTRAL = 0x02014b50;
const LOCAL = 0x04034b50;
/** Hosts whose external attributes hold a Unix mode: Unix, and macOS. */
const UNIX_HOSTS = new Set([3, 19]);
const S_IFMT = 0o170000;
const S_IFREG = 0o100000;
const S_IFDIR = 0o040000;
const S_IFLNK = 0o120000;
/** The longest path an entry may have, in characters. */
const MAX_PATH = 1_000;

/** Whether the data starts as a zip archive does. */
export function looksLikeZip(data: Buffer): boolean {
  if (data.length < 22) return false;
  const first = data.readUInt32LE(0);
  return first === LOCAL || (first === EOCD && data.length === 22);
}

/** The name of an entry, as its flags say it is written: UTF-8, or the old single-byte encoding. */
function nameOf(raw: Buffer, utf8: boolean): string {
  if (utf8 || raw.every((byte) => byte < 0x80)) return raw.toString("utf8");
  return raw.toString("latin1");
}

/**
 * Reads and checks the archive's directory: every entry, with where its data is. Nothing is
 * written. A refusal says, in words, which rule the archive breaks.
 */
export function readZip(data: Buffer, limits: ZipLimits): ZipRead {
  try {
    return readDirectory(data, limits);
  } catch {
    // An offset past the end, read anyway: the archive is damaged.
    return { refused: "it is damaged" };
  }
}

function readDirectory(data: Buffer, limits: ZipLimits): ZipRead {
  const refuse = (why: string): ZipRead => ({ refused: why });
  // The end of the central directory: 22 bytes, then a comment of up to 65,535.
  let end = -1;
  for (let at = data.length - 22; at >= Math.max(0, data.length - 22 - 0xffff); at--) {
    if (data.readUInt32LE(at) === EOCD && at + 22 + data.readUInt16LE(at + 20) <= data.length) {
      end = at;
      break;
    }
  }
  if (end < 0) return refuse("it is not a zip archive that can be read");
  if (end >= 20 && data.readUInt32LE(end - 20) === ZIP64_LOCATOR) return refuse("it is a ZIP64 archive, which is not unpacked here");
  const disk = data.readUInt16LE(end + 4);
  const cdDisk = data.readUInt16LE(end + 6);
  const onDisk = data.readUInt16LE(end + 8);
  const count = data.readUInt16LE(end + 10);
  const cdSize = data.readUInt32LE(end + 12);
  const cdAt = data.readUInt32LE(end + 16);
  if (count === 0xffff || cdSize === 0xffffffff || cdAt === 0xffffffff) return refuse("it is a ZIP64 archive, which is not unpacked here");
  if (disk !== 0 || cdDisk !== 0 || onDisk !== count) return refuse("it is split across several files");
  if (count > limits.entries) return refuse(`it has more than ${limits.entries.toLocaleString("en-US")} entries`);
  if (cdAt + cdSize > end) return refuse("its directory is damaged");

  const entries: ZipEntry[] = [];
  const seen = new Set<string>();
  /** Every folder unpacking would make: those entries name, and every parent their paths imply. */
  const folders = new Set<string>();
  let files = 0;
  /** Each entry's record in the archive: from its local header to the end of its packed data. */
  const records: { from: number; to: number }[] = [];
  let bytes = 0;
  let at = cdAt;
  for (let i = 0; i < count; i++) {
    if (at + 46 > cdAt + cdSize || data.readUInt32LE(at) !== CENTRAL) return refuse("its directory is damaged");
    const host = data.readUInt8(at + 5);
    const flags = data.readUInt16LE(at + 8);
    const method = data.readUInt16LE(at + 10);
    const crc = data.readUInt32LE(at + 16);
    const compressed = data.readUInt32LE(at + 20);
    const size = data.readUInt32LE(at + 24);
    const nameLength = data.readUInt16LE(at + 28);
    const extraLength = data.readUInt16LE(at + 30);
    const commentLength = data.readUInt16LE(at + 32);
    const external = data.readUInt32LE(at + 38);
    const local = data.readUInt32LE(at + 42);
    const next = at + 46 + nameLength + extraLength + commentLength;
    if (next > cdAt + cdSize) return refuse("its directory is damaged");
    const raw = nameOf(data.subarray(at + 46, at + 46 + nameLength), (flags & 0x800) !== 0);
    at = next;

    if ((flags & 0x1) !== 0 || (flags & 0x40) !== 0) return refuse("it is encrypted");
    if (compressed === 0xffffffff || size === 0xffffffff || local === 0xffffffff) return refuse("it is a ZIP64 archive, which is not unpacked here");
    if (method !== 0 && method !== 8) return refuse("it is packed in a way that is not read here");
    // The path: no absolute path, no drive, no `..`, nothing unprintable.
    const name = raw.replace(/\\/g, "/");
    if (name === "" || name.length > MAX_PATH) return refuse("an entry has no name, or too long a one");
    if (/[\u0000-\u001f\u007f]/.test(name)) return refuse("an entry's name holds characters that are not printable");
    if (name.startsWith("/") || /^[A-Za-z]:/.test(name)) return refuse(`an entry has an absolute path (${name.slice(0, 80)})`);
    const parts = name.split("/").filter((part) => part !== "" && part !== ".");
    if (parts.some((part) => part === "..")) return refuse(`an entry's path climbs out of the archive (${name.slice(0, 80)})`);
    if (parts.length === 0) return refuse("an entry has no name");
    // What it is: a link, or anything but a plain file or a folder, breaks the rules.
    const mode = UNIX_HOSTS.has(host) ? external >>> 16 : 0;
    const type = mode & S_IFMT;
    if (type === S_IFLNK) return refuse(`it holds a link (${name.slice(0, 80)})`);
    if (type !== 0 && type !== S_IFREG && type !== S_IFDIR) return refuse(`it holds an entry that is neither a file nor a folder (${name.slice(0, 80)})`);
    const folder = name.endsWith("/") || type === S_IFDIR || (!UNIX_HOSTS.has(host) && (external & 0x10) !== 0);
    if (folder && size !== 0) return refuse("its directory is damaged");
    const kept = parts.join("/");
    if (seen.has(kept)) return refuse(`it names one entry twice (${kept.slice(0, 80)})`);
    seen.add(kept);
    // A path may be a thousand characters long: a few files could make hundreds of folders each.
    // Every folder counts toward the limit as a file does, once. A folder in the set has all its
    // parents in it already, so the walk up stops at the first one known.
    if (folder) folders.add(kept);
    else files += 1;
    for (let cut = kept.lastIndexOf("/"); cut > 0 && !folders.has(kept.slice(0, cut)); cut = kept.lastIndexOf("/", cut - 1)) folders.add(kept.slice(0, cut));
    if (files + folders.size > limits.entries) return refuse(`unpacked, it would make more than ${limits.entries.toLocaleString("en-US")} files and folders`);

    // Where its data is: after its local header, which must be there, before the directory.
    if (local + 30 > cdAt || data.readUInt32LE(local) !== LOCAL) return refuse("its entries are damaged");
    if ((data.readUInt16LE(local + 6) & 0x1) !== 0) return refuse("it is encrypted");
    const start = local + 30 + data.readUInt16LE(local + 26) + data.readUInt16LE(local + 28);
    if (start + compressed > cdAt) return refuse("its entries are damaged");
    records.push({ from: local, to: start + compressed });
    if (!folder) {
      bytes += size;
      if (bytes > limits.bytes) return refuse(`unpacked, it would be larger than ${Math.round(limits.bytes / (1024 * 1024))} MB`);
    }
    entries.push({ path: kept, folder, method: method as 0 | 8, compressed, size, crc, data: start });
  }
  // Each entry on bytes of its own: names that share a record, or a record inside another's data,
  // would inflate the same bytes again for each name while the archive stays small. Records that
  // only touch, end to start, are an archive as it should be.
  let reach = 0;
  for (const one of records.sort((a, b) => a.from - b.from)) {
    if (one.from < reach) return refuse("its entries overlap");
    reach = one.to;
  }
  // A path that is a file and also holds entries, as a folder would.
  const filePaths = new Set(entries.filter((one) => !one.folder).map((one) => one.path));
  for (const one of entries) {
    const parts = one.path.split("/");
    for (let i = 1; i < parts.length; i++) {
      if (filePaths.has(parts.slice(0, i).join("/"))) return refuse(`it names one path both as a file and as a folder (${parts.slice(0, i).join("/").slice(0, 80)})`);
    }
  }
  return { entries, files, bytes };
}

/** An entry's data, inflated no larger than its entry says, and checked against its CRC. Throws when it is not what the directory says. */
function contentOf(data: Buffer, entry: ZipEntry): Buffer {
  const packed = data.subarray(entry.data, entry.data + entry.compressed);
  let out: Buffer;
  if (entry.method === 0) out = packed;
  else {
    try {
      // One byte more than it should be: more than that, and zlib stops.
      out = inflateRawSync(packed, { maxOutputLength: entry.size + 1 });
    } catch {
      throw new Error(`an entry is damaged, or larger than it says (${entry.path.slice(0, 80)})`);
    }
  }
  if (out.length !== entry.size || crc32(out) >>> 0 !== entry.crc >>> 0) throw new Error(`an entry is damaged, or larger than it says (${entry.path.slice(0, 80)})`);
  return out;
}

/**
 * Unpacks a checked archive into `into`, a folder that does not exist yet, beside which a folder
 * of the same name with a random end is used while it is made. Nothing is left behind when an
 * entry fails its check: the error says why, in words.
 */
export async function unpackZip(data: Buffer, checked: Extract<ZipRead, { entries: ZipEntry[] }>, into: string): Promise<void> {
  const making = `${into}.unpacking-${randomBytes(4).toString("hex")}`;
  await mkdir(making, { mode: 0o755 });
  try {
    for (const entry of checked.entries) {
      const target = path.join(making, ...entry.path.split("/"));
      // Never outside the folder: checked above, and once more here.
      if (target !== making && !target.startsWith(`${making}${path.sep}`)) throw new Error("an entry's path climbs out of the archive");
      if (entry.folder) {
        await mkdir(target, { recursive: true, mode: 0o755 });
        continue;
      }
      await mkdir(path.dirname(target), { recursive: true, mode: 0o755 });
      // A new file each time: nothing is written through what is already there.
      await writeFile(target, contentOf(data, entry), { flag: "wx", mode: 0o644 });
    }
    await rename(making, into);
  } catch (error) {
    await rm(making, { recursive: true, force: true });
    throw error;
  }
}
