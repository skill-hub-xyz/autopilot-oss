/**
 * Made-up data: Feature detail's Files changed, what each sample pull request changes, file by
 * file. Between them the samples show every kind of file the card draws: added, changed,
 * deleted, renamed with and without changes, a picture, one long enough to start folded, one
 * too large to show, and folders that hold one folder alone.
 */
import type { DiffFile, DiffHunk, FeatureDetail, FeatureFiles, PullFiles, RepoKey } from "../api/types";

const range = (start: number, count: number) => (count === 1 ? `${start}` : `${start},${count}`);

/** A hunk from its lines, each with its mark; its header counts them as Git does. */
function hunk(oldStart: number, newStart: number, lines: string[], heading = ""): DiffHunk {
  const old = lines.filter((line) => line.startsWith(" ") || line.startsWith("-")).length;
  const now = lines.filter((line) => line.startsWith(" ") || line.startsWith("+")).length;
  const header = `@@ -${range(oldStart, old)} +${range(newStart, now)} @@${heading === "" ? "" : ` ${heading}`}`;
  return { header, oldStart, newStart, lines };
}

function changed(path: string, status: DiffFile["status"], hunks: DiffHunk[] | null, more: Partial<DiffFile> = {}): DiffFile {
  const lines = (hunks ?? []).flatMap((each) => each.lines);
  return {
    path,
    from: null,
    status,
    additions: lines.filter((line) => line.startsWith("+")).length,
    deletions: lines.filter((line) => line.startsWith("-")).length,
    binary: false,
    hunks,
    ...more,
  };
}

const added = (path: string, lines: string[]) => changed(path, "added", [hunk(0, 1, lines.map((line) => `+${line}`))]);
const deleted = (path: string, lines: string[]) => changed(path, "deleted", [hunk(1, 0, lines.map((line) => `-${line}`))]);
const picture = (path: string) => changed(path, "added", [], { binary: true });

/** A burst of failed sign-ins from one address, two seconds apart, from the documentation range. */
const ATTEMPTS_FIXTURE = [
  "[",
  ...Array.from({ length: 420 }, (_, i) => `  { "ip": "203.0.113.7", "at": ${1767225600 + i * 2} }${i === 419 ? "" : ","}`),
  "]",
];

/** ENG-911's backend half: sign-in attempts limited per account and per address. */
function backendLimits(): DiffFile[] {
  return [
    added("migrations/0042_sign_in_failures.sql", [
      "CREATE TABLE sign_in_failures (",
      "  id          bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,",
      "  account_id  uuid REFERENCES accounts (id) ON DELETE CASCADE,",
      "  address     cidr NOT NULL,",
      "  failed_at   timestamptz NOT NULL DEFAULT now()",
      ");",
      "",
      "CREATE INDEX sign_in_failures_account ON sign_in_failures (account_id, failed_at);",
      "CREATE INDEX sign_in_failures_address ON sign_in_failures (address, failed_at);",
    ]),
    added("src/auth/limits/window/slidingWindow.ts", [
      "/** Counts failures in the last few minutes, and says how long to wait once there were too many. */",
      "export class SlidingWindow {",
      "  private readonly failures = new Map<string, number[]>();",
      "",
      "  constructor(private readonly limit: number, private readonly seconds: number) {}",
      "",
      "  fail(key: string, at: number): { blocked: boolean; retryAfter: number } {",
      "    const kept = (this.failures.get(key) ?? []).filter((each) => each > at - this.seconds);",
      "    const blocked = kept.length >= this.limit;",
      "    if (!blocked) kept.push(at);",
      "    this.failures.set(key, kept);",
      "    return { blocked, retryAfter: blocked ? kept[0]! + this.seconds - at : 0 };",
      "  }",
      "}",
    ]),
    added("src/auth/limits/window/slidingWindow.test.ts", [
      'import { describe, expect, it } from "vitest";',
      'import attempts from "../../../../test/fixtures/sign-in-attempts.json";',
      'import { SlidingWindow } from "./slidingWindow";',
      "",
      'describe("SlidingWindow", () => {',
      '  it("lets 20 failures from an address through in 15 minutes, and no more", () => {',
      "    const window = new SlidingWindow(20, 15 * 60);",
      "    const blocked = attempts.filter(({ ip, at }) => window.fail(ip, at).blocked);",
      "    expect(blocked).toHaveLength(400);",
      "  });",
      "",
      '  it("says how long to wait", () => {',
      "    const window = new SlidingWindow(1, 900);",
      '    window.fail("a", 0);',
      '    expect(window.fail("a", 60).retryAfter).toBe(840);',
      "  });",
      "});",
    ]),
    changed("src/auth/signIn/routes.ts", "modified", [
      hunk(1, 1, [
        ' import { Router } from "express";',
        '+import { limits } from "../limits";',
        ' import { findAccount } from "../accounts/lookup";',
        '-import { needsCaptcha } from "../legacyCaptcha";',
        ' import { checkPassword } from "./password";',
      ]),
      hunk(18, 18, [
        ' router.post("/sign-in", async (req, res) => {',
        "-  if (await needsCaptcha(req.ip)) return res.status(400).json({ error: \"captcha required\" });",
        "   const account = await findAccount(req.body.email);",
        "+  const wait = await limits.check({ accountId: account?.id ?? null, address: req.ip });",
        "+  if (wait > 0) return res.status(429).set(\"Retry-After\", String(wait)).json({ error: \"too many attempts\" });",
        "   if (!account || !(await checkPassword(account, req.body.password))) {",
      ], "export const router = Router();"),
    ]),
    deleted("src/auth/legacyCaptcha.ts", [
      'import { redis } from "../redis";',
      "",
      "/** The picture puzzle shown after three failures from one address, before sign-in had limits. */",
      "export async function needsCaptcha(address: string) {",
      "  const failures = Number(await redis.get(`captcha:${address}`));",
      "  return failures >= 3;",
      "}",
    ]),
    changed(
      "src/auth/accounts/lookup.ts",
      "renamed",
      [
        hunk(4, 4, [
          " export async function findAccount(email: string) {",
          "-  return accounts.findOne({ email });",
          "+  return accounts.findOne({ email: email.trim().toLowerCase() });",
          " }",
        ]),
      ],
      { from: "src/auth/accounts.ts" },
    ),
    added("test/fixtures/sign-in-attempts.json", ATTEMPTS_FIXTURE),
    picture("docs/sign-in-limits.png"),
    changed("docs/api.md", "modified", [
      hunk(40, 40, [
        " ## Sign-in",
        " ",
        "-`POST /sign-in` asks for a captcha after three failures from one address.",
        "\\ No newline at end of file",
        "+`POST /sign-in` answers 429 with `Retry-After` after 5 failures for one account, or 20 from one address,",
        "+in 15 minutes. IPv6 addresses are counted by their /64.",
      ]),
    ]),
    // A lock file's diff is too large to show: its counts are all there is.
    changed("pnpm-lock.yaml", "modified", null, { additions: 1342, deletions: 318 }),
  ];
}

/** ENG-911's web half: the sign-in page says how long to wait. */
function webLimits(): DiffFile[] {
  return [
    changed("src/api/auth.ts", "modified", [
      hunk(22, 22, [
        " export async function signIn(email: string, password: string) {",
        "   const res = await post(\"/sign-in\", { email, password });",
        "+  if (res.status === 429) return { ok: false as const, retryAfter: Number(res.headers.get(\"Retry-After\")) };",
        "   return res.ok ? { ok: true as const } : { ok: false as const, retryAfter: 0 };",
      ]),
    ]),
    changed("src/screens/sign-in/header/SignInHeader.tsx", "renamed", [], { from: "src/screens/sign-in/SignInHeader.tsx" }),
    added("src/screens/sign-in/wait/WaitNotice.tsx", [
      'import { minutesLeft } from "./minutes";',
      "",
      "/** Says how long to wait after too many sign-in attempts. */",
      "export function WaitNotice({ retryAfter }: { retryAfter: number }) {",
      "  if (retryAfter <= 0) return null;",
      "  const minutes = minutesLeft(retryAfter);",
      "  return (",
      '    <p role="alert">',
      "      Too many attempts. Try again in {minutes} {minutes === 1 ? \"minute\" : \"minutes\"}.",
      "    </p>",
      "  );",
      "}",
    ]),
    added("src/screens/sign-in/wait/WaitNotice.test.tsx", [
      'import { render, screen } from "@testing-library/react";',
      'import { WaitNotice } from "./WaitNotice";',
      "",
      'it("says how many minutes are left", () => {',
      "  render(<WaitNotice retryAfter={61} />);",
      '  expect(screen.getByRole("alert")).toHaveTextContent("Try again in 2 minutes.");',
      "});",
    ]),
    added("src/screens/sign-in/wait/minutes.ts", [
      "/** Whole minutes, rounded up, so a person never comes back a few seconds too early. */",
      "export const minutesLeft = (seconds: number) => Math.max(1, Math.ceil(seconds / 60));",
    ]),
  ];
}

/** ENG-912: edits made offline, accepted once and only on the version they were made from, on the server. */
function backendEdits(): DiffFile[] {
  return [
    added("migrations/0043_task_versions.sql", ["ALTER TABLE tasks ADD COLUMN version integer NOT NULL DEFAULT 1;"]),
    added("src/tasks/edits/apply.ts", [
      'import { db } from "../../db";',
      "",
      "/** Applies an edit once, by its key, and only to the version of the task it was made from. */",
      "export async function applyEdit(taskId: string, edit: { key: string; baseVersion: number; fields: object }) {",
      '  const done = await db.oneOrNone("SELECT version FROM applied_edits WHERE key = $1", [edit.key]);',
      "  if (done) return { applied: true, version: done.version };",
      '  const task = await db.one("SELECT version FROM tasks WHERE id = $1 FOR UPDATE", [taskId]);',
      "  if (task.version !== edit.baseVersion) return { applied: false, conflict: task.version };",
      "  return { applied: true, version: await db.updateTask(taskId, edit.fields, edit.key) };",
      "}",
    ]),
    added("src/tasks/edits/apply.test.ts", [
      'import { expect, it } from "vitest";',
      'import { applyEdit } from "./apply";',
      "",
      'it("applies an edit sent twice only once", async () => {',
      '  const edit = { key: "k1", baseVersion: 1, fields: { title: "Ship it" } };',
      '  expect(await applyEdit("t1", edit)).toEqual(await applyEdit("t1", edit));',
      "});",
    ]),
    changed("src/tasks/routes.ts", "modified", [
      hunk(9, 9, [
        ' router.get("/tasks/:id", requireMember, show);',
        '+router.post("/tasks/:id/edits", requireMember, applyEditRoute);',
        ' router.patch("/tasks/:id", requireMember, update);',
      ]),
    ]),
    picture("docs/offline-edits.png"),
  ];
}

/** Any other sample pull request: the change itself, and its test. */
function plain(repo: RepoKey, title: string): DiffFile[] {
  const words = title.toLowerCase().replace(/[^a-z ]/g, "").split(" ").filter((word) => word.length > 3);
  const name = words.slice(0, 2).join("-") || "change";
  const where = repo === "web" ? `src/screens/${name}` : repo === "mobile" ? `app/screens/${name}` : `src/${name}`;
  const ext = repo === "backend" ? "ts" : "tsx";
  return [
    changed(`${where}/index.${ext}`, "modified", [
      hunk(12, 12, [
        ` // ${title}`,
        "-export const enabled = false;",
        "+export const enabled = true;",
        " ",
      ]),
    ]),
    added(`${where}/index.test.${ext}`, [
      'import { expect, it } from "vitest";',
      'import { enabled } from "./index";',
      "",
      `it("${title.replaceAll('"', "'")}", () => {`,
      "  expect(enabled).toBe(true);",
      "});",
    ]),
  ];
}

/** What one sample pull request changes. */
export function sampleChanges(key: string, title: string, repo: RepoKey): DiffFile[] {
  if (key === "ENG-911") return repo === "web" ? webLimits() : backendLimits();
  if (key === "ENG-912") return backendEdits();
  return plain(repo, title);
}

/** A pull request's own counts, from its files. */
export function sampleCounts(files: readonly DiffFile[]): { files: number; additions: number; deletions: number } {
  return {
    files: files.length,
    additions: files.reduce((sum, file) => sum + file.additions, 0),
    deletions: files.reduce((sum, file) => sum + file.deletions, 0),
  };
}

/** Files changed for a sample ticket, from its detail: each pull request at its head commit. */
export function sampleFiles(detail: FeatureDetail, generatedAt: string): FeatureFiles {
  const pulls = detail.repos.flatMap((row): PullFiles[] => {
    if (row.pull === null) return [];
    const files = sampleChanges(detail.key, detail.title, row.repo);
    return [
      {
        repo: row.repo,
        pull: { repo: row.pull.repo, number: row.pull.number, url: row.pull.url, state: row.pull.state },
        headSha: row.pull.headSha,
        files: row.pull.files,
        additions: row.pull.additions,
        deletions: row.pull.deletions,
        changed: files,
        tooLarge: files.some((file) => file.hunks === null),
      },
    ];
  });
  return { key: detail.key, title: detail.title, pulls, generatedAt };
}
