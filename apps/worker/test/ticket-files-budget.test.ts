import { execFileSync } from "node:child_process";
import { existsSync, lstatSync, mkdtempSync, readdirSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { crc32, deflateRawSync } from "node:zlib";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { TicketFile, TicketFilesAnswer } from "@autopilot/core";
import { MAKING, TICKETS_DIR } from "../src/context";
import { RunLog } from "../src/log";
import type { FetchLike } from "../src/public-fetch";
import { TicketFiles, type FileLimits, type FilesPort } from "../src/ticket-files";

/**
 * The bytes of tickets' files one run may hold (ticket-files.ts, TICKET_FILE_LIMITS.runBytes),
 * when the `ticket` tool fetches several tickets' files at the same time: never more counted, nor
 * on disk, than the limit, and what a failed fetch counted is given back. Linear's uploads and the
 * control function are made up. Every name is made up.
 */

const MARK = "m1a2r3k4";
const signed = (id: string) => `https://uploads.linear.app/org-1/${id}/${id}?signature=made-up-signature-of-${id}`;
const file = (name: string, id: string): TicketFile => ({ name, kind: "file", from: "attachment", url: signed(id) });
const list = (key: string, files: TicketFile[]): TicketFilesAnswer => ({ key, files, left: [] });

let root: string;
beforeEach(() => {
  root = realpathSync(mkdtempSync(path.join(tmpdir(), "autopilot-budget-")));
});
afterEach(() => {
  execFileSync("chmod", ["-R", "u+w", root]);
  rmSync(root, { recursive: true, force: true });
});

/** A file's bytes, or what answers its address, given the tickets' folder. */
type Served = Buffer | ((home: string) => Promise<Response | Buffer> | Response | Buffer);

/** The run's tickets' files, with a made-up control function and made-up uploads. */
function setup(lists: Record<string, TicketFilesAnswer>, served: Record<string, Served>, limits: Partial<FileLimits>) {
  const home = path.join(root, "work", "others", TICKETS_DIR);
  const downloads: string[] = [];
  const port: FilesPort = {
    ticketFiles: async (ticket) => structuredClone(lists[ticket ?? "own"] ?? { refused: `Linear has no ticket ${ticket} in the team ENG.` }),
  };
  const fetchImpl: FetchLike = async (url) => {
    const id = new URL(url).pathname.split("/")[2] ?? "";
    downloads.push(id);
    const found = served[id];
    if (found === undefined) return new Response("no", { status: 404 });
    const body = typeof found === "function" ? await found(home) : found;
    return body instanceof Response ? body : new Response(new Uint8Array(body), { status: 200, headers: { "content-length": String(body.length) } });
  };
  const ticketFiles = new TicketFiles({ home, own: "ENG-42", port, fetch: fetchImpl, log: new RunLog(Date.now, () => {}), events: { phase: () => {}, doing: () => {}, emit: () => {} }, limits });
  return { ticketFiles, home, downloads };
}

/** Every byte of the files under a folder, the packed and the unpacked. */
function bytesIn(dir: string): number {
  if (!existsSync(dir)) return 0;
  return readdirSync(dir, { withFileTypes: true }).reduce((sum, entry) => {
    const full = path.join(dir, entry.name);
    return sum + (entry.isDirectory() ? bytesIn(full) : lstatSync(full).size);
  }, 0);
}

/** A promise opened by hand, and answers that wait for it. */
function gate() {
  let open = () => {};
  const opened = new Promise<void>((resolve) => (open = resolve));
  const after =
    (answer: Buffer | (() => Response)) =>
    async (): Promise<Response | Buffer> => {
      await opened;
      return typeof answer === "function" ? answer() : answer;
    };
  return { open: () => open(), after };
}

const wait = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/** A one-file zip archive, its file `size` bytes of the same letter: small packed, large unpacked. */
function zipOf(name: string, size: number): Buffer {
  const raw = Buffer.alloc(size, "a");
  const packed = deflateRawSync(raw);
  const bytes = Buffer.from(name);
  const local = Buffer.alloc(30);
  local.writeUInt32LE(0x04034b50, 0);
  local.writeUInt16LE(20, 4);
  local.writeUInt16LE(8, 8);
  local.writeUInt32LE(crc32(raw), 14);
  local.writeUInt32LE(packed.length, 18);
  local.writeUInt32LE(size, 22);
  local.writeUInt16LE(bytes.length, 26);
  const head = Buffer.alloc(46);
  head.writeUInt32LE(0x02014b50, 0);
  head.writeUInt16LE((3 << 8) | 20, 4);
  head.writeUInt16LE(20, 6);
  head.writeUInt16LE(8, 10);
  head.writeUInt32LE(crc32(raw), 16);
  head.writeUInt32LE(packed.length, 20);
  head.writeUInt32LE(size, 24);
  head.writeUInt16LE(bytes.length, 28);
  head.writeUInt32LE(0o100644 * 0x10000, 38);
  const body = Buffer.concat([local, bytes, packed]);
  const directory = Buffer.concat([head, bytes]);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(1, 8);
  end.writeUInt16LE(1, 10);
  end.writeUInt32LE(directory.length, 12);
  end.writeUInt32LE(body.length, 16);
  return Buffer.concat([body, directory, end]);
}

describe("the run's bytes of tickets' files", () => {
  it("are never passed by downloads made at the same time", async () => {
    const open = gate();
    const keys = ["ENG-1", "ENG-2", "ENG-3"];
    const t = setup(
      Object.fromEntries(keys.map((key, i) => [key, list(key, [file(`invoice-${i + 1}.pdf`, `inv${i + 1}`)])])),
      Object.fromEntries(keys.map((_, i) => [`inv${i + 1}`, open.after(Buffer.alloc(400, i))])),
      { runBytes: 1_000 },
    );
    const said = Promise.all(keys.map((key) => t.ticketFiles.forTool(key, MARK)));
    // Every download that can start, started, and waiting.
    await wait(100);
    open.open();
    const [one, two, three] = await said;
    expect(one!.text).toContain("ENG-1's pictures and files: 1 file");
    expect(two!.text).toContain("ENG-2's pictures and files: 1 file");
    expect(three!.text).toContain('- "invoice-3.pdf": not fetched, past the 1 KB of tickets\' files one run may hold');
    expect(bytesIn(t.home)).toBe(800);
    // One after another: the third was cut off at the 200 bytes left.
    expect(t.downloads).toEqual(["inv1", "inv2", "inv3"]);
  });

  it("are never passed by archives unpacked at the same time", async () => {
    const open = gate();
    const orders = zipOf("orders.csv", 1_400);
    const invoices = zipOf("invoices.csv", 1_400);
    const t = setup(
      { "ENG-1": list("ENG-1", [file("orders.zip", "o1")]), "ENG-2": list("ENG-2", [file("invoices.zip", "i1")]) },
      { o1: open.after(orders), i1: open.after(invoices) },
      { runBytes: 3_000 },
    );
    const said = Promise.all(["ENG-1", "ENG-2"].map((key) => t.ticketFiles.forTool(key, MARK)));
    await wait(100);
    open.open();
    const [first, second] = await said;
    expect(first!.text).toContain(`unpacked into ${path.join(t.home, "ENG-1", "orders")}: 1 file`);
    expect(second!.text).toContain("left packed: unpacked, it would pass the 3 KB of tickets' files one run may hold");
    expect(bytesIn(t.home)).toBe(orders.length + 1_400 + invoices.length);
    expect(bytesIn(t.home)).toBeLessThanOrEqual(3_000);
  });

  it("are given back by a fetch that fails, for the next one to use", async () => {
    // ENG-1's first file is written; as its second is asked for, the folder it is made in goes,
    // so nothing of ENG-1 can be put in its place.
    const t = setup(
      { "ENG-1": list("ENG-1", [file("orders.pdf", "o1"), file("invoices.pdf", "i1")]), "ENG-2": list("ENG-2", [file("totals.pdf", "t1")]) },
      {
        o1: Buffer.alloc(600, 1),
        i1: (home) => {
          for (const one of readdirSync(path.join(home, MAKING))) rmSync(path.join(home, MAKING, one), { recursive: true, force: true });
          return new Response("no", { status: 404 });
        },
        t1: Buffer.alloc(1_000, 2),
      },
      { runBytes: 1_000 },
    );
    expect(await t.ticketFiles.forTool("ENG-1", MARK)).toEqual({ text: "ENG-1's pictures and files could not be fetched just now: go on without them, or ask the person.", isError: true });
    expect(existsSync(path.join(t.home, "ENG-1"))).toBe(false);
    // Nothing of it is on disk, and nothing of it is counted: the whole limit is there for ENG-2.
    expect(t.ticketFiles.dirs()).toEqual([]);
    const next = await t.ticketFiles.forTool("ENG-2", MARK);
    expect(next.text).toContain(`- "totals.pdf", a file attached to the ticket: ${path.join(t.home, "ENG-2", "totals.pdf")}`);
    expect(bytesIn(t.home)).toBe(1_000);
  });

  it("count nothing for a download that breaks off or an archive that cannot be unpacked", async () => {
    const open = gate();
    // Its directory says 10 bytes; its data is 2,000.
    const damaged = zipOf("orders.csv", 2_000);
    damaged.writeUInt32LE(10, 22);
    damaged.writeUInt32LE(10, damaged.length - 22 - 46 - "orders.csv".length + 24);
    const broken = () =>
      new Response(
        new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(new Uint8Array(600));
            controller.error(new Error("connection reset"));
          },
        }),
        { status: 200 },
      );
    const t = setup(
      {
        "ENG-1": list("ENG-1", [file("orders.pdf", "b1"), file("orders.zip", "z1")]),
        "ENG-2": list("ENG-2", [file("totals.pdf", "t1")]),
      },
      { b1: open.after(broken), z1: damaged, t1: Buffer.alloc(1_000 - damaged.length, 3) },
      { runBytes: 1_000 },
    );
    const said = Promise.all(["ENG-1", "ENG-2"].map((key) => t.ticketFiles.forTool(key, MARK)));
    await wait(50);
    open.open();
    const [first, second] = await said;
    expect(first!.text).toContain('- "orders.pdf": not fetched, the download broke off');
    expect(first!.text).toContain("left packed: an entry is damaged, or larger than it says (orders.csv)");
    expect(second!.text).toContain(`- "totals.pdf", a file attached to the ticket: ${path.join(t.home, "ENG-2", "totals.pdf")}`);
    expect(bytesIn(t.home)).toBe(1_000);
  });
});
