// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { NEWER_SAID, compareCopies, type ImportedRow, type NewerVersionData, type ReadCopyFile, type SkillReadingData } from "@autopilot/core/screens";
import { ImportedRows } from "../src/screens/skill-import/Imported";
import { NewerVersionPage } from "../src/screens/skill-import/Newer";
import { KeptSkillPage } from "../src/screens/skill-import/pages";
import { SKILL_IMPORT_SAMPLES } from "../src/sample/skill-import";
import { NOW, resetBrowser, serve, signedIn } from "./support";

/** A newer version of an imported skill (step 4): the row's mark, the page in each state, and Move. */

const FROM = "8b41d07c2e9f1a3b5d7c9e0f2a4b6c8d0e1f3a5b";
const TO = "c52e9f3a8d1b4c6e0f2a7b9d3e5c1f8a0b2d4e6f";
const OLD_COPY = "2".repeat(64);
const NEW_COPY = "9".repeat(64);
const PATH = "/api/settings/skills/imported/safe-migrations/newer";
const enc = (text: string) => new TextEncoder().encode(text);
const file = (path: string, text: string, program = false): ReadCopyFile => ({ path, program, data: enc(text), text });

const CALM = { does: ["Write a migration."], reaches: [], by: "Codex · High effort", effort: "high", at: new Date(NOW).toISOString(), read: ["SKILL.md"], unread: [] };
const data = (over: Partial<NewerVersionData> = {}): NewerVersionData => ({
  name: "safe-migrations",
  source: { owner: "example-org", repo: "agent-skills", path: "skills/safe-migrations", ref: "main" },
  from: { commit: FROM, at: "2026-11-14T10:00:00.000Z", copy: OLD_COPY },
  to: { commit: TO, at: "2026-12-09T10:00:00.000Z" },
  state: "read",
  refused: null,
  comparison: compareCopies([file("SKILL.md", "a\nb\n")], [file("SKILL.md", "a\nc\n"), file("references/locks.md", "x\n")]),
  reading: { state: "kept", reading: CALM },
  change: { state: "kept", lines: ["Batches are now at most 10,000 rows."], by: "Codex · High effort", at: new Date(NOW).toISOString() },
  copy: NEW_COPY,
  ...over,
});

beforeEach(() => {
  vi.stubGlobal("scrollTo", vi.fn());
  signedIn();
});
afterEach(() => {
  cleanup();
  resetBrowser();
});

const posts = (calls: ReturnType<typeof serve>, url: string) => calls.filter((call) => call.method === "POST" && call.url === url).map((call) => JSON.parse(call.body ?? "null"));

describe("the mark", () => {
  const row: ImportedRow = {
    name: "safe-migrations",
    description: "Write a migration.",
    source: { owner: "example-org", repo: "agent-skills", path: "skills/safe-migrations", ref: "main" },
    commit: FROM,
    committedAt: new Date(NOW).toISOString(),
    addedBy: "dev-lee",
    addedAt: new Date(NOW).toISOString(),
    on: [],
    programs: 0,
  };

  it("says a newer version exists on the library's row, with a link to what changed, and nothing when there is none", () => {
    const { container, rerender } = render(<ImportedRows rows={[{ ...row, newer: { commit: TO, at: new Date(NOW).toISOString() } }]} unreadable={false} />);
    expect(container.querySelector(".skill-import__newer")?.textContent).toBe("A newer version exists. See what changed");
    expect(screen.getByRole("link", { name: "See what changed" }).getAttribute("href")).toBe("/settings/skills/imported/safe-migrations/newer");
    rerender(<ImportedRows rows={[{ ...row, moved: { by: "dev-lee", at: new Date(NOW).toISOString() } }]} unreadable={false} />);
    expect(container.querySelector(".skill-import__newer")).toBeNull();
    expect(container.textContent).toContain("Moved by dev-lee");
  });

  it("is on the skill's own page too, with a fixed version and an unreadable source in words", async () => {
    const kept: SkillReadingData = {
      look: null,
      name: "safe-migrations",
      description: "Write a migration.",
      source: { owner: "example-org", repo: "agent-skills", path: "skills/safe-migrations", ref: "main" },
      commit: FROM,
      committedAt: new Date(NOW).toISOString(),
      licence: { name: "MIT", where: "skill" },
      asksToUse: null,
      counts: { files: 1, bytes: 4, programs: 0 },
      copy: OLD_COPY,
      files: [{ path: "SKILL.md", program: false, bytes: 4, text: "a\nb\n" }],
      kept: { addedBy: "dev-lee", addedAt: new Date(NOW).toISOString(), on: [], moved: { by: "sample-approver", at: new Date(NOW).toISOString(), from: TO } },
      newer: { commit: TO, at: new Date(NOW).toISOString() },
      watch: { goneOn: "2026-12-12T12:00:00.000Z" },
    };
    serve({ "GET /api/settings/skills/imported/safe-migrations": { status: 200, body: kept } });
    const { container } = render(<KeptSkillPage params={{ name: "safe-migrations" }} />);
    await screen.findByRole("link", { name: "See what changed" });
    expect(container.textContent).toContain("Its source could not be read on 12 Dec 2026. Autopilot's copy is unchanged.");
    expect(container.textContent).toContain("From c52e9f3 by sample-approver");
    cleanup();
    serve({ "GET /api/settings/skills/imported/safe-migrations": { status: 200, body: { ...kept, newer: null, watch: "fixed" } } });
    const fixed = render(<KeptSkillPage params={{ name: "safe-migrations" }} />);
    await screen.findByText(NEWER_SAID.fixed);
    expect(fixed.container.querySelector(".skill-import__newer")).toBeNull();
  });
});

describe("the newer version's page", () => {
  it("shows the versions, the difference with line numbers, the calm reading with what changed, and Move", async () => {
    serve({ [`GET ${PATH}`]: { status: 200, body: data() } });
    const { container } = render(<NewerVersionPage params={{ name: "safe-migrations" }} />);
    await screen.findByRole("button", { name: "Move to this version" });
    expect(container.textContent).toContain("8b41d07, 14 Nov 2026");
    expect(container.textContent).toContain("c52e9f3, 9 Dec 2026");
    expect(container.textContent).toContain("Autopilot never moves a skill by itself. Until you do, every run uses 8b41d07.");
    expect(container.textContent).toContain("2 files changed from 8b41d07 to c52e9f3. No program was added.");
    expect(container.textContent).toContain("Batches are now at most 10,000 rows.");
    expect(container.textContent).toContain(NEWER_SAID.runsKeep);
    const rows = [...container.querySelectorAll(".diff-line")].map((row) => [row.getAttribute("data-kind"), row.textContent]);
    expect(rows).toContainEqual(["del", "2−b"]);
    expect(rows).toContainEqual(["add", "2+c"]);
    // Nothing from the skill is a link.
    expect(container.querySelectorAll("a[href^='http']")).toHaveLength(0);
  });

  it("says a file left out of a comparison too long in its own words, with its sizes", async () => {
    const comparison = compareCopies([file("SKILL.md", "a\n")], [file("SKILL.md", "b\n"), file("scripts/x.sh", "#!/bin/sh\n", true)], 10);
    serve({ [`GET ${PATH}`]: { status: 200, body: data({ comparison }) } });
    const { container } = render(<NewerVersionPage params={{ name: "safe-migrations" }} />);
    await screen.findByText("Too long to show with the rest of the change. 2 bytes before, 2 bytes now.");
    expect(container.textContent).toContain("A program was added: scripts/x.sh");
  });

  it("says a program added first, in amber", async () => {
    const comparison = compareCopies([file("SKILL.md", "a\n")], [file("SKILL.md", "a\n"), file("scripts/x.sh", "#!/bin/sh\n", true)]);
    serve({ [`GET ${PATH}`]: { status: 200, body: data({ comparison }) } });
    const { container } = render(<NewerVersionPage params={{ name: "safe-migrations" }} />);
    await screen.findByText("A program was added: scripts/x.sh");
    expect(container.textContent).not.toContain(NEWER_SAID.noProgram);
  });

  it("reads the newer version once when it opens on one not read yet, then shows it", async () => {
    const calls = serve({
      [`GET ${PATH}`]: [{ status: 200, body: data({ state: "unread", comparison: null, reading: null, change: null, copy: null }) }, { status: 200, body: data() }],
      [`POST ${PATH}/read`]: { status: 200, body: { ok: true } },
    });
    render(<NewerVersionPage params={{ name: "safe-migrations" }} />);
    await screen.findByText(/Reading the newer version from GitHub/);
    await waitFor(() => expect(posts(calls, `${PATH}/read`)).toHaveLength(1));
  });

  it("moves by the new copy's key, and says runs under way keep theirs", async () => {
    const calls = serve({ [`GET ${PATH}`]: { status: 200, body: data() }, [`POST ${PATH}/move`]: { status: 200, body: { ok: true } } });
    render(<NewerVersionPage params={{ name: "safe-migrations" }} />);
    fireEvent.click(await screen.findByRole("button", { name: "Move to this version" }));
    expect((await screen.findByText(/^Moved to c52e9f3\./)).textContent).toContain("Runs under way keep 8b41d07.");
    expect(posts(calls, `${PATH}/move`)).toEqual([{ copy: NEW_COPY }]);
  });

  it("offers no Move while Codex reads the new version, and says what changed is being written", async () => {
    serve({ [`GET ${PATH}`]: { status: 200, body: data({ reading: { state: "reading", since: new Date(NOW).toISOString() }, change: { state: "reading", since: new Date(NOW).toISOString() } }) } });
    const { container } = render(<NewerVersionPage params={{ name: "safe-migrations" }} />);
    await screen.findByText("Move waits for Codex's reading of the new version.");
    expect(screen.queryByRole("button", { name: "Move to this version" })).toBeNull();
    expect(container.textContent).toContain("Codex is writing what changed");
  });

  it("does not wait for what changed: Move is offered once the reading is kept; a failed one offers Ask Codex what changed, not the reading's Ask Codex again", async () => {
    const calls = serve({
      [`GET ${PATH}`]: { status: 200, body: data({ change: { state: "failed", why: "Codex gave no answer in 15 minutes." } }) },
      [`POST /api/settings/skills/changes/${OLD_COPY}/${NEW_COPY}/read`]: { status: 200, body: { ok: true } },
    });
    render(<NewerVersionPage params={{ name: "safe-migrations" }} />);
    await screen.findByRole("button", { name: "Move to this version" });
    fireEvent.click(screen.getByRole("button", { name: "Ask Codex what changed" }));
    expect(screen.queryByRole("button", { name: "Ask Codex again" })).toBeNull();
    expect(await screen.findByRole("button", { name: "Asking what changed" })).toBeTruthy();
    await waitFor(() => expect(posts(calls, `/api/settings/skills/changes/${OLD_COPY}/${NEW_COPY}/read`)).toHaveLength(1));
  });

  it("says why a newer version cannot be moved to, and offers no Move", async () => {
    serve({ [`GET ${PATH}`]: { status: 200, body: data({ state: "refused", refused: NEWER_SAID.otherName("other", "safe-migrations"), copy: null, reading: null, change: null }) } });
    const { container } = render(<NewerVersionPage params={{ name: "safe-migrations" }} />);
    await screen.findByText("The newer version names itself other, not safe-migrations. Add it as a skill of its own.");
    expect(container.textContent).toContain("You keep 8b41d07.");
    expect(screen.queryByRole("button", { name: "Move to this version" })).toBeNull();
  });

  it("says a newest commit that changes nothing", async () => {
    serve({ [`GET ${PATH}`]: { status: 200, body: data({ state: "same", comparison: null, reading: null, change: null, copy: null }) } });
    render(<NewerVersionPage params={{ name: "safe-migrations" }} />);
    await screen.findByText(NEWER_SAID.same);
  });
});

describe("in sample mode", () => {
  const route = (method: string, path: string) => SKILL_IMPORT_SAMPLES.find((one) => one.method === method && one.path === path)!;
  const get = async (name: string, scenario: string | null = null) =>
    (await route("GET", "/api/settings/skills/imported/:name/newer").answer({ params: { name }, body: null, scenario } as never)).body as NewerVersionData;

  it("draws the calm case, the amber one, one whose lines are being written, and one at a fixed commit", async () => {
    const calm = await get("safe-migrations");
    expect(calm.comparison!.files).toHaveLength(2);
    expect(calm.comparison!.programsAdded).toEqual([]);
    expect(calm.reading).toMatchObject({ state: "kept", reading: { reaches: [] } });
    const amber = await get("release-notes");
    expect(amber.comparison!.programsAdded).toEqual(["scripts/post-notes.sh"]);
    expect(amber.reading).toMatchObject({ state: "kept" });
    expect((amber.reading as { reading: { reaches: unknown[] } }).reading.reaches.length).toBeGreaterThan(0);
    expect((await get("commit-messages")).change).toMatchObject({ state: "reading" });
    expect((await get("a11y-check")).state).toBe("none");
    expect((await get("safe-migrations", "unread")).state).toBe("unread");
  });
});
