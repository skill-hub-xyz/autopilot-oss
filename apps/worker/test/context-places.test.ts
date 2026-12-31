import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { CONTEXT_LIMITS, type CopyRef, type RepositoryAsk, type RepositoryGrant } from "@autopilot/core";
import { RunContext, type CopyMaker } from "../src/context";
import { RunLog } from "../src/log";

/**
 * The `repository` tool's copies (context.ts): at most six a run, each holding its place from the
 * moment it is asked for, so that reads asked at the same time cannot all pass; and a folder of
 * its own for each copy, whatever the default branch is called. The control function and the
 * copies are made up here: no git, no network. Every name is made up.
 */

const LIMIT = `You have read ${CONTEXT_LIMITS.copies} copies of other repositories in this run, the most one run may: use the copies you have, or ask the person.`;
const NOT_NOW = "billing could not be read just now: go on without it, or ask the person.";
const NO_SUCH_PULL = "There is no pull request #404 of billing that Autopilot holds for a ticket.";
/** A pull request whose copy breaks off as it is made. */
const BREAKS = 500;

let root: string;
beforeEach(() => {
  root = realpathSync(mkdtempSync(path.join(tmpdir(), "autopilot-places-")));
});
afterEach(() => {
  // The copies are read-only: made writable again to be removed.
  execFileSync("chmod", ["-R", "u+w", root]);
  rmSync(root, { recursive: true, force: true });
});

const commitOf = (ref: CopyRef) => ("pull" in ref ? String(ref.pull).padStart(40, "0") : "b".repeat(40));
const refLine = (ref: CopyRef) => ("pull" in ref ? `pull ${ref.pull}` : `branch ${ref.branch}`);

/**
 * A run's context with a made-up control function: "billing" (and "invoices", the name another
 * setting gives the same repository) at `branch` or a pull request's head. With `gated`, every copy
 * waits for `open()` before it is made, so several are in the making at once.
 */
function setup(options: { branch?: string; gated?: boolean } = {}) {
  const asked: RepositoryAsk[] = [];
  /** Every copy that was made, in the order they were. */
  const copied: CopyRef[] = [];
  let open = () => {};
  const gate = options.gated ? new Promise<void>((resolve) => (open = resolve)) : Promise.resolve();
  const copy: CopyMaker = async (grant, into) => {
    if ("pull" in grant.ref && grant.ref.pull === BREAKS) throw new Error("the clone broke off");
    await gate;
    copied.push(grant.ref);
    mkdirSync(into, { recursive: true });
    writeFileSync(path.join(into, "orders.ts"), `// ${refLine(grant.ref)}\n`);
    return { commit: commitOf(grant.ref) };
  };
  const home = path.join(root, "work", "others");
  mkdirSync(home, { recursive: true });
  const ctx = new RunContext({
    calls: {
      lookUp: async () => ({ refused: "not in these tests" }),
      readRepository: async (ask): Promise<RepositoryGrant> => {
        asked.push(ask);
        if (ask.pull === 404) return { refused: NO_SUCH_PULL };
        return {
          name: "billing",
          owner: "acme",
          repo: "billing",
          cloneUrl: "https://github.com/acme/billing.git",
          ref: ask.pull === undefined ? { branch: options.branch ?? "main" } : { pull: ask.pull },
          token: "made-up-token-of-one-read",
          expiresAt: "2030-01-01T00:00:00Z",
        };
      },
    },
    home,
    copy,
    others: [{ name: "billing", kind: "backend", what: "the invoices API" }],
    log: new RunLog(Date.now, () => {}),
    events: { phase: () => {}, doing: () => {}, emit: () => {} },
    mark: "m1a2r3k4",
  });
  const read = (pull?: number, name = "billing") => ctx.repository({ name, why: "to see how an invoice is totalled", ...(pull === undefined ? {} : { pull }) });
  return { ctx, home, asked, copied, read, open: () => open() };
}

/** Lets every step that waits on nothing but the steps before it go on. */
const settle = () => new Promise<void>((resolve) => setImmediate(resolve));

const pulls = (...numbers: number[]) => numbers.map((n) => `pull-${n}`).sort();

describe("the six copies a run", () => {
  it("make one copy of a repository asked for by two other names at the same time, and by its own while that is made", async () => {
    const t = setup({ gated: true });
    // "invoices" and "ledger" are other names of billing: neither request knows it until the
    // control function answers, and both answers come before either copy is made.
    const asked = [t.read(undefined, "invoices"), t.read(undefined, "ledger")];
    await settle();
    const own = t.read();
    await settle();
    t.open();
    const said = await Promise.all([...asked, own]);
    expect(said.map((one) => one.isError)).toEqual([undefined, undefined, undefined]);
    expect(t.copied).toEqual([{ branch: "main" }]);
    expect(readdirSync(path.join(t.home, "billing"))).toEqual(["main"]);
    // One place of the six is taken: five more copies are made, and the one after is refused.
    const more = await Promise.all([1, 2, 3, 4, 5, 6].map((n) => t.read(n)));
    expect(more.slice(0, 5).map((one) => one.isError)).toEqual(Array(5).fill(undefined));
    expect(more[5]).toEqual({ text: LIMIT, isError: true });
  });

  it("hold for requests made at the same time: ten at once give six copies and four refusals", async () => {
    const t = setup();
    const said = await Promise.all(Array.from({ length: 10 }, (_, i) => t.read(i + 1)));
    expect(said.slice(0, 6).map((one) => one.isError)).toEqual(Array(6).fill(undefined));
    expect(said.slice(6)).toEqual(Array(4).fill({ text: LIMIT, isError: true }));
    expect(readdirSync(path.join(t.home, "billing")).sort()).toEqual(pulls(1, 2, 3, 4, 5, 6));
    // The four refused were never asked of the control function.
    expect(t.asked.map((one) => one.pull)).toEqual([1, 2, 3, 4, 5, 6]);
    // A copy made is still given; a new one is still refused.
    expect((await t.read(3)).text).toContain("You have this copy already");
    expect(await t.read(11)).toEqual({ text: LIMIT, isError: true });
  });

  it.each([
    { kind: "refused", pull: 404, name: "billing" },
    { kind: "failed", pull: BREAKS, name: "billing" },
    // "invoices" is billing by another name: pull request 1's copy, still in the making.
    { kind: "same-copy", pull: 1, name: "invoices" },
  ])("give a $kind request's place back for the next one, while five are in the making", async ({ kind, pull, name }) => {
    const t = setup({ gated: true });
    const making = [1, 2, 3, 4, 5].map((n) => t.read(n));
    const other = t.read(pull, name);
    // A refused or a failed request is over before the next is asked; the same copy waits for pull request 1's.
    if (kind === "same-copy") await settle();
    else await other;
    // The sixth place is free again: one more copy is made, and the one after it is refused.
    const sixth = t.read(6);
    const seventh = t.read(7);
    t.open();
    expect(await seventh).toEqual({ text: LIMIT, isError: true });
    expect((await sixth).isError).toBeUndefined();
    for (const one of await Promise.all(making)) expect(one.isError).toBeUndefined();
    const said = await other;
    if (kind === "refused") expect(said).toEqual({ text: NO_SUCH_PULL, isError: true });
    else if (kind === "failed") expect(said).toEqual({ text: NOT_NOW, isError: true });
    else expect(said.text).toContain(`is in ${path.join(t.home, "billing", "pull-1")}.`);
    expect(readdirSync(path.join(t.home, "billing")).sort()).toEqual(pulls(1, 2, 3, 4, 5, 6));
  });

  it("give every place back that is not a copy made, one request after another", async () => {
    const t = setup();
    expect((await t.read(404)).isError).toBe(true);
    expect((await t.read(BREAKS)).isError).toBe(true);
    expect((await t.read(1)).isError).toBeUndefined();
    expect((await t.read(1, "invoices")).text).toContain(`is in ${path.join(t.home, "billing", "pull-1")}.`);
    for (const pull of [2, 3, 4, 5, 6]) expect((await t.read(pull)).isError, `pull ${pull}`).toBeUndefined();
    expect(await t.read(7)).toEqual({ text: LIMIT, isError: true });
  });
});

describe("a copy's folder", () => {
  it.each([
    { order: "the default branch first", pullFirst: false },
    { order: "the pull request first", pullFirst: true },
  ])("is its own when the default branch is named as a pull request's folder ($order)", async ({ pullFirst }) => {
    const t = setup({ branch: "pull-31" });
    const early = pullFirst ? await t.read(31) : undefined;
    const branch = await t.read();
    const pull = early ?? (await t.read(31));
    const billing = path.join(t.home, "billing");
    expect(branch.text).toContain(`at its default branch, pull-31, commit ${"b".repeat(40)}, is in ${path.join(billing, "branch-pull-31")}.`);
    expect(pull.text).toContain(`at the head of pull request #31, commit ${commitOf({ pull: 31 })}, is in ${path.join(billing, "pull-31")}.`);
    // Both side by side, each with its own commit's files.
    expect(readdirSync(billing).sort()).toEqual(["branch-pull-31", "pull-31"]);
    expect(readFileSync(path.join(billing, "branch-pull-31", "orders.ts"), "utf8")).toBe("// branch pull-31\n");
    expect(readFileSync(path.join(billing, "pull-31", "orders.ts"), "utf8")).toBe("// pull 31\n");
  });

  it("keeps every other name as it was, and sets apart any whose safe form reads as a pull request's", async () => {
    const cases: [string, string][] = [
      ["main", "main"],
      ["release/2.0", "release-2.0"],
      ["pull-request-docs", "pull-request-docs"],
      ["pulls-31", "pulls-31"],
      ["pull-31a", "pull-31a"],
      ["branch-pull-31", "branch-pull-31"],
      // Made safe, these read as pull request 31's folder (on a disk that ignores case, too).
      ["pull/31", "branch-pull-31"],
      ["Pull-31", "branch-Pull-31"],
    ];
    for (const [branch, folder] of cases) {
      const t = setup({ branch });
      expect((await t.read()).text, branch).toContain(`is in ${path.join(t.home, "billing", folder)}.`);
      execFileSync("chmod", ["-R", "u+w", root]);
      rmSync(path.join(root, "work"), { recursive: true, force: true });
    }
  });
});
