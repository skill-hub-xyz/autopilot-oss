import { mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { crc32, deflateRawSync } from "node:zlib";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { TICKET_FILE_LIMITS } from "@autopilot/core";
import { readZip, unpackZip } from "../src/unzip";

/**
 * Two of the zip reader's rules (unzip.ts), on archives made here byte by byte: every folder
 * unpacking would make counts toward the entries, as every file does, those a long path implies
 * too; and no two entries share the bytes of one record. Every name is made up.
 */

const LIMITS = { entries: TICKET_FILE_LIMITS.archiveEntries, bytes: TICKET_FILE_LIMITS.archiveBytes };

let root: string;
beforeEach(() => {
  root = realpathSync(mkdtempSync(path.join(tmpdir(), "autopilot-unzip-")));
});
afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

// --- archives, made here -------------------------------------------------------------------------

interface Entry {
  name: string;
  data?: string | Buffer;
  method?: 0 | 8;
}

const rawOf = (entry: Entry) => Buffer.from(entry.data ?? "");
const packedOf = (entry: Entry) => ((entry.method ?? 8) === 8 ? deflateRawSync(rawOf(entry)) : rawOf(entry));

/** An entry's record: its local header, its name, and its packed bytes. */
function record(entry: Entry): Buffer {
  const name = Buffer.from(entry.name, "utf8");
  const packed = packedOf(entry);
  const head = Buffer.alloc(30);
  head.writeUInt32LE(0x04034b50, 0);
  head.writeUInt16LE(20, 4);
  head.writeUInt16LE(0x800, 6);
  head.writeUInt16LE(entry.method ?? 8, 8);
  head.writeUInt32LE(crc32(rawOf(entry)), 14);
  head.writeUInt32LE(packed.length, 18);
  head.writeUInt32LE(rawOf(entry).length, 22);
  head.writeUInt16LE(name.length, 26);
  return Buffer.concat([head, name, packed]);
}

/** An entry's line in the central directory, `name` pointing at the record at `offset`. */
function central(entry: Entry, offset: number, name = entry.name): Buffer {
  const bytes = Buffer.from(name, "utf8");
  const head = Buffer.alloc(46);
  head.writeUInt32LE(0x02014b50, 0);
  head.writeUInt16LE((3 << 8) | 20, 4);
  head.writeUInt16LE(20, 6);
  head.writeUInt16LE(0x800, 8);
  head.writeUInt16LE(entry.method ?? 8, 10);
  head.writeUInt32LE(crc32(rawOf(entry)), 16);
  head.writeUInt32LE(packedOf(entry).length, 20);
  head.writeUInt32LE(rawOf(entry).length, 24);
  head.writeUInt16LE(bytes.length, 28);
  head.writeUInt32LE((name.endsWith("/") ? 0o040755 : 0o100644) * 0x10000, 38);
  head.writeUInt32LE(offset, 42);
  return Buffer.concat([head, bytes]);
}

/** The records as laid out, then the directory as given, then its end. */
function archive(records: Buffer[], directory: Buffer[]): Buffer {
  const body = Buffer.concat(records);
  const list = Buffer.concat(directory);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(directory.length, 8);
  end.writeUInt16LE(directory.length, 10);
  end.writeUInt32LE(list.length, 12);
  end.writeUInt32LE(body.length, 16);
  return Buffer.concat([body, list, end]);
}

/** An ordinary archive: each entry's record after the one before it, the directory in the same order. */
function zip(entries: Entry[]): Buffer {
  const records = entries.map(record);
  const offsets = records.map((_, i) => records.slice(0, i).reduce((sum, one) => sum + one.length, 0));
  return archive(records, entries.map((entry, i) => central(entry, offsets[i]!)));
}

const filesIn = (dir: string): string[] =>
  readdirSync(dir, { withFileTypes: true }).flatMap((entry) => (entry.isDirectory() ? filesIn(path.join(dir, entry.name)).map((one) => `${entry.name}/${one}`) : [entry.name]));

// --- the folders it would make --------------------------------------------------------------------

describe("the folders an archive would make", () => {
  it("count toward its entries: a few files hundreds of folders deep are refused", () => {
    // Five files, each 450 folders deep under a folder of its own: 2,250 folders from five entries.
    const deep = zip(["a", "b", "c", "d", "e"].map((top) => ({ name: `${top}/${"d/".repeat(449)}order.txt`, data: "1" })));
    expect(readZip(deep, LIMITS)).toEqual({ refused: "unpacked, it would make more than 2,000 files and folders" });
    // The same few files side by side pass.
    expect(readZip(zip(["a", "b", "c", "d", "e"].map((top) => ({ name: `${top}/order.txt`, data: "1" }))), LIMITS)).toMatchObject({ files: 5 });
  });

  it("let an ordinary archive through, unpacked as it was", async () => {
    const ordinary = zip([
      { name: "orders/" },
      { name: "orders/2026/" },
      { name: "orders/2026/january.csv", data: "id,total\n1,40\n" },
      { name: "orders/2026/february.csv", data: "id,total\n2,55\n" },
      { name: "invoices/totals.csv", data: "month,total\njanuary,40\n" },
      { name: "README.txt", data: "Orders and invoices." },
    ]);
    const checked = readZip(ordinary, LIMITS);
    if ("refused" in checked) throw new Error(checked.refused);
    expect(checked.files).toBe(4);
    const into = path.join(root, "orders");
    await unpackZip(ordinary, checked, into);
    expect(filesIn(into).sort()).toEqual(["README.txt", "invoices/totals.csv", "orders/2026/february.csv", "orders/2026/january.csv"]);
  });

  it("are counted exactly: each distinct folder once, whether an entry names it or a path implies it", () => {
    const entries: Entry[] = [
      // orders, orders/2026 and the file: 3.
      { name: "orders/2026/january.csv", data: "1" },
      // The file: 4.
      { name: "orders/2026/february.csv", data: "2" },
      // Named, and implied already: still 4.
      { name: "orders/" },
      // invoices and invoices/paid: 6.
      { name: "invoices/paid/" },
      // The file: 7.
      { name: "invoices/paid/one.csv", data: "3" },
      // members and the file: 9.
      { name: "members/group.txt", data: "4" },
      // The file: 10.
      { name: "totals.csv", data: "5" },
    ];
    const at = readZip(zip(entries), { entries: 10, bytes: LIMITS.bytes });
    expect(at).toMatchObject({ files: 5 });
    // One folder deeper, the same seven entries: 11.
    const deeper = entries.map((one) => (one.name === "members/group.txt" ? { ...one, name: "members/active/group.txt" } : one));
    expect(readZip(zip(deeper), { entries: 10, bytes: LIMITS.bytes })).toEqual({ refused: "unpacked, it would make more than 10 files and folders" });
    expect(readZip(zip(deeper), { entries: 11, bytes: LIMITS.bytes })).toMatchObject({ files: 5 });
    // One empty folder more, named by an entry: 11.
    expect(readZip(zip([...entries, { name: "archive/" }]), { entries: 10, bytes: LIMITS.bytes })).toEqual({ refused: "unpacked, it would make more than 10 files and folders" });
  });
});

// --- the records ----------------------------------------------------------------------------------

describe("an archive's records", () => {
  it("are refused when two names point at one record", () => {
    const order: Entry = { name: "orders.csv", data: "id,total\n".repeat(200) };
    const shared = archive([record(order)], [central(order, 0), central(order, 0, "invoices.csv")]);
    expect(readZip(shared, LIMITS)).toEqual({ refused: "its entries overlap" });
    // Many names on one record, as a bomb would have it.
    const many = archive([record(order)], Array.from({ length: 50 }, (_, i) => central(order, 0, `copy-${i}.csv`)));
    expect(readZip(many, LIMITS)).toEqual({ refused: "its entries overlap" });
  });

  it("are refused when one record sits inside another's packed bytes", () => {
    // A stored file whose bytes are, whole, the record of another entry.
    const inner: Entry = { name: "invoice.txt", data: "total 40" };
    const outer: Entry = { name: "orders.bin", data: record(inner), method: 0 };
    const nested = archive([record(outer)], [central(outer, 0), central(inner, 30 + Buffer.byteLength(outer.name))]);
    expect(readZip(nested, LIMITS)).toEqual({ refused: "its entries overlap" });
  });

  it("pass when they only touch, end to start, or have a gap between them, in any order in the directory", async () => {
    const entries: Entry[] = [
      { name: "orders.csv", data: "id,total\n1,40\n" },
      { name: "invoices/", data: "" },
      { name: "invoices/paid.csv", data: "id\n1\n", method: 0 },
      { name: "members.txt", data: "a group of three" },
    ];
    const records = entries.map(record);
    const offsets = records.map((_, i) => records.slice(0, i).reduce((sum, one) => sum + one.length, 0));
    // Touching: each record starts where the one before it ends. The directory lists them backwards.
    const touching = archive(records, entries.map((entry, i) => central(entry, offsets[i]!)).reverse());
    const checked = readZip(touching, LIMITS);
    if ("refused" in checked) throw new Error(checked.refused);
    await unpackZip(touching, checked, path.join(root, "touching"));
    expect(readFileSync(path.join(root, "touching", "invoices", "paid.csv"), "utf8")).toBe("id\n1\n");
    expect(readFileSync(path.join(root, "touching", "members.txt"), "utf8")).toBe("a group of three");
    // With 16 bytes between each record and the next, as a data descriptor would leave.
    const gap = Buffer.alloc(16);
    const spaced = archive(records.flatMap((one) => [one, gap]), entries.map((entry, i) => central(entry, offsets[i]! + 16 * i)));
    expect(readZip(spaced, LIMITS)).toMatchObject({ files: 3 });
  });
});
