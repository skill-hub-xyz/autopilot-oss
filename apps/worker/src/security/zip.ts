import { open } from "node:fs/promises";
import { inflateRawSync } from "node:zlib";

/**
 * Reads the files of a zip archive one by one, as OSV publishes each ecosystem's records
 * (all.zip: one JSON file a vulnerability). Only what OSV's archives use is read: files stored
 * as they are or deflated, with ZIP64 for archives of more than 65,535 files. Nothing is
 * written anywhere: each file's bytes are handed to the caller and dropped.
 */

const EOCD = 0x06054b50;
const ZIP64_LOCATOR = 0x07064b50;
const ZIP64_EOCD = 0x06064b50;
const CENTRAL = 0x02014b50;
const LOCAL = 0x04034b50;

/** The largest one file of the archive may be once inflated. An OSV record is a few kilobytes. */
const MAX_ENTRY_BYTES = 32_000_000;
/** The largest the archive's directory may be. */
const MAX_DIRECTORY_BYTES = 512_000_000;

export class ZipError extends Error {}

interface Entry {
  name: string;
  method: number;
  compressed: number;
  size: number;
  offset: number;
}

const big = (value: bigint): number => {
  if (value > BigInt(Number.MAX_SAFE_INTEGER)) throw new ZipError("The archive is too large.");
  return Number(value);
};

/** Calls `each` with every file's name and bytes, in the archive's order. Folders are skipped. */
export async function eachZipFile(file: string, each: (name: string, bytes: Buffer) => void | Promise<void>): Promise<number> {
  return await walk(file, each);
}

/** Calls `each` with every file's name, from the archive's directory: nothing is inflated. */
export async function eachZipEntry(file: string, each: (name: string) => void): Promise<number> {
  return await walk(file, null, each);
}

async function walk(
  file: string,
  each: ((name: string, bytes: Buffer) => void | Promise<void>) | null,
  named?: (name: string) => void,
): Promise<number> {
  const handle = await open(file, "r");
  try {
    const { size } = await handle.stat();
    const read = async (position: number, length: number): Promise<Buffer> => {
      if (position < 0 || length < 0 || position + length > size) throw new ZipError("The archive is cut short.");
      const bytes = Buffer.alloc(length);
      let got = 0;
      while (got < length) {
        const { bytesRead } = await handle.read(bytes, got, length - got, position + got);
        if (bytesRead === 0) throw new ZipError("The archive is cut short.");
        got += bytesRead;
      }
      return bytes;
    };

    // The end record is in the last 64 KB and 22 bytes: its comment is at most 65,535 bytes.
    const tailLength = Math.min(size, 65_557);
    const tail = await read(size - tailLength, tailLength);
    let at = -1;
    for (let i = tail.length - 22; i >= 0; i--) {
      if (tail.readUInt32LE(i) === EOCD) {
        at = i;
        break;
      }
    }
    if (at === -1) throw new ZipError("It is not a zip archive.");
    let count = tail.readUInt16LE(at + 10);
    let directorySize = tail.readUInt32LE(at + 12);
    let directoryOffset = tail.readUInt32LE(at + 16);
    if (count === 0xffff || directorySize === 0xffffffff || directoryOffset === 0xffffffff) {
      const locatorAt = size - tailLength + at - 20;
      const locator = await read(locatorAt, 20);
      if (locator.readUInt32LE(0) !== ZIP64_LOCATOR) throw new ZipError("The archive's ZIP64 record is missing.");
      const record = await read(big(locator.readBigUInt64LE(8)), 56);
      if (record.readUInt32LE(0) !== ZIP64_EOCD) throw new ZipError("The archive's ZIP64 record cannot be read.");
      count = big(record.readBigUInt64LE(32));
      directorySize = big(record.readBigUInt64LE(40));
      directoryOffset = big(record.readBigUInt64LE(48));
    }
    if (directorySize > MAX_DIRECTORY_BYTES) throw new ZipError("The archive's directory is too large.");
    const directory = await read(directoryOffset, directorySize);

    const entries: Entry[] = [];
    let p = 0;
    for (let n = 0; n < count; n++) {
      if (p + 46 > directory.length || directory.readUInt32LE(p) !== CENTRAL) throw new ZipError("The archive's directory cannot be read.");
      const method = directory.readUInt16LE(p + 10);
      let compressed = directory.readUInt32LE(p + 20);
      let length = directory.readUInt32LE(p + 24);
      const nameLength = directory.readUInt16LE(p + 28);
      const extraLength = directory.readUInt16LE(p + 30);
      const commentLength = directory.readUInt16LE(p + 32);
      let offset = directory.readUInt32LE(p + 42);
      const name = directory.toString("utf8", p + 46, p + 46 + nameLength);
      // ZIP64: the sizes and the offset that do not fit are in the extra field, in this order.
      let extra = p + 46 + nameLength;
      const extraEnd = extra + extraLength;
      while (extra + 4 <= extraEnd) {
        const id = directory.readUInt16LE(extra);
        const fieldLength = directory.readUInt16LE(extra + 2);
        if (id === 0x0001) {
          let q = extra + 4;
          if (length === 0xffffffff) {
            length = big(directory.readBigUInt64LE(q));
            q += 8;
          }
          if (compressed === 0xffffffff) {
            compressed = big(directory.readBigUInt64LE(q));
            q += 8;
          }
          if (offset === 0xffffffff) offset = big(directory.readBigUInt64LE(q));
        }
        extra += 4 + fieldLength;
      }
      p = extraEnd + commentLength;
      if (!name.endsWith("/")) entries.push({ name, method, compressed, size: length, offset });
    }

    if (each === null) {
      for (const entry of entries) named?.(entry.name);
      return entries.length;
    }
    for (const entry of entries) {
      if (entry.size > MAX_ENTRY_BYTES) throw new ZipError(`${entry.name} is too large to read.`);
      const local = await read(entry.offset, 30);
      if (local.readUInt32LE(0) !== LOCAL) throw new ZipError("A file of the archive cannot be read.");
      const start = entry.offset + 30 + local.readUInt16LE(26) + local.readUInt16LE(28);
      const raw = await read(start, entry.compressed);
      let bytes: Buffer;
      if (entry.method === 0) bytes = raw;
      else if (entry.method === 8) bytes = inflateRawSync(raw, { maxOutputLength: MAX_ENTRY_BYTES });
      else throw new ZipError(`${entry.name} is packed in a way that is not read here.`);
      await each(entry.name, bytes);
    }
    return entries.length;
  } finally {
    await handle.close();
  }
}

/** How many files an archive holds, by its directory alone. Throws when it is no zip archive. */
export async function countZipFiles(file: string): Promise<number> {
  let count = 0;
  await eachZipEntry(file, () => {
    count += 1;
  });
  return count;
}
