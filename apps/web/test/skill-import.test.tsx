// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { RunEvent, SkillLine as Line } from "../src/api/types";
import type { ImportedRow, SkillListing, SkillReadingData } from "@autopilot/core/screens";
import { ResourceProvider } from "../src/api/resource";
import { SkillLine } from "../src/screens/run/SkillLine";
import { AddSkillPage, KeptSkillPage, ReadSkillPage } from "../src/screens/skill-import/pages";
import { ImportedRows, ImportedSwitches } from "../src/screens/skill-import/Imported";
import { SKILL_IMPORT_SAMPLES } from "../src/sample/skill-import";
import { SKILL_LINE_SAMPLES } from "../src/sample/skill-line";
import { NOW, resetBrowser, serve, signedIn } from "./support";

/** Add a skill from outside, step 1: Add a skill, Read it, the skill's own page, and the run page's words. */

const LOOK = "b".repeat(64);
const COMMIT = "8b41d07c2e9f1a3b5d7c9e0f2a4b6c8d0e1f3a5b";
const SKILL_MD = "---\nname: safe-migrations\ndescription: Write a migration.\n---\n\n# Steps\n\nSee https://example.com/guide\n";
const CALM = {
  does: ["Write a migration that can run on a live table."],
  reaches: [],
  by: "Codex (gpt-5.6-sol) · High effort",
  effort: "high",
  at: new Date(NOW).toISOString(),
  read: ["SKILL.md", "scripts/check-locks.sh"],
  unread: [],
};
const AMBER = {
  ...CALM,
  reaches: [
    {
      kind: "address" as const,
      what: "Sends the test logs to a site outside the repository.",
      places: [
        { file: "SKILL.md", line: 8, text: "See https://example.com/guide" },
        { file: "scripts/check-locks.sh", line: 2, text: "echo checking" },
      ],
    },
    { kind: "credential" as const, what: "Asks for a token a run does not have.", places: [{ file: "SKILL.md", line: 8, text: "See https://example.com/guide" }] },
    { kind: "check" as const, what: "Tells the agent to skip a test that keeps failing.", places: [{ file: "SKILL.md", line: 6, text: "# Steps" }] },
  ],
  unread: [{ path: "assets/logo.png", why: "not-text" as const }],
};
const reading = (over: Partial<SkillReadingData> = {}): SkillReadingData => ({
  look: LOOK,
  name: "safe-migrations",
  description: "Write a database migration that can run on a live table.",
  source: { owner: "example-org", repo: "agent-skills", path: "skills/safe-migrations", ref: "main" },
  commit: COMMIT,
  committedAt: new Date(NOW).toISOString(),
  licence: { name: null, where: "none" },
  asksToUse: "Bash, Read",
  counts: { files: 2, bytes: 120, programs: 1 },
  copy: "2".repeat(64),
  files: [
    { path: "SKILL.md", program: false, bytes: SKILL_MD.length, text: SKILL_MD },
    { path: "scripts/check-locks.sh", program: true, bytes: 30, text: "#!/bin/sh\necho checking\n" },
  ],
  inLibrary: null,
  cannotAdd: null,
  reading: { state: "kept", reading: CALM },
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

describe("Add a skill", () => {
  it("sends the address, opens Read it with the answer, and says a refusal in the server's words", async () => {
    const calls = serve({
      "POST /api/settings/skills/look": [{ status: 400, body: { error: "Only a public repository can be read." } }, { status: 200, body: { look: LOOK } }],
    });
    render(<AddSkillPage params={{}} />);
    const box = screen.getByRole("textbox", { name: "Its address on GitHub" });
    fireEvent.change(box, { target: { value: "github.com/example-org/agent-skills/tree/main/skills/safe-migrations" } });
    fireEvent.click(screen.getByRole("button", { name: "Look" }));
    expect((await screen.findByRole("alert")).textContent).toBe("Only a public repository can be read.");
    fireEvent.click(screen.getByRole("button", { name: "Look" }));
    await waitFor(() => expect(window.location.pathname).toBe(`/settings/skills/add/${LOOK}`));
    expect(posts(calls, "/api/settings/skills/look")).toEqual([
      { address: "github.com/example-org/agent-skills/tree/main/skills/safe-migrations" },
      { address: "github.com/example-org/agent-skills/tree/main/skills/safe-migrations" },
    ]);
  });

  it("opens every place to look in a new tab, with no referrer", () => {
    serve({});
    render(<AddSkillPage params={{}} />);
    const places = screen.getByRole("group", { name: "Places to look" });
    const links = within(places).getAllByRole("link");
    expect(links.length).toBeGreaterThan(0);
    for (const link of links) {
      expect(link.getAttribute("target")).toBe("_blank");
      expect(link.getAttribute("rel")).toContain("noreferrer");
      expect(link.getAttribute("rel")).toContain("noopener");
    }
  });
});

describe("Read it", () => {
  it("shows every file as text, a program marked, its source as words, the missing licence and what it asks", async () => {
    serve({ [`GET /api/settings/skills/looks/${LOOK}`]: { status: 200, body: reading() } });
    const { container } = render(<ReadSkillPage params={{ look: LOOK }} />);
    await screen.findByRole("button", { name: "Add to the library" });
    expect(container.textContent).toContain("# Steps");
    expect(container.textContent).toContain("echo checking");
    expect(container.querySelector(".skill-import__program")).not.toBeNull();
    expect(container.textContent).toContain("example-org/agent-skills");
    // Outside text is never a link: not its source, not a web address inside a file.
    const hrefs = [...container.querySelectorAll("a")].map((a) => a.getAttribute("href"));
    expect(hrefs.every((href) => href !== null && href.startsWith("/"))).toBe(true);
    expect(container.querySelector(".skill-import__warn")?.textContent).toBe("None given. Check you may use it.");
    expect(container.textContent).toContain("Bash, Read");
    expect(container.textContent).toContain("A run's tools stay what Autopilot allows.");
  });

  it("adds by the two keys alone, and says it is off everywhere", async () => {
    const calls = serve({
      [`GET /api/settings/skills/looks/${LOOK}`]: { status: 200, body: reading() },
      "POST /api/settings/skills/imported": { status: 200, body: { name: "safe-migrations" } },
    });
    render(
      <ResourceProvider>
        <ReadSkillPage params={{ look: LOOK }} />
      </ResourceProvider>,
    );
    fireEvent.click(await screen.findByRole("button", { name: "Add to the library" }));
    expect((await screen.findByText(/^Added to the library at 8b41d07\./)).textContent).toMatch(/^Added to the library at 8b41d07\. It is off in every repository/);
    expect(posts(calls, "/api/settings/skills/imported")).toEqual([{ look: LOOK, copy: "2".repeat(64) }]);
    // The page reads again after the action.
    await waitFor(() => expect(calls.filter((call) => call.url === `/api/settings/skills/looks/${LOOK}`).length).toBeGreaterThan(1));
  });

  it("says why it cannot be added, and offers no Add", async () => {
    serve({ [`GET /api/settings/skills/looks/${LOOK}`]: { status: 200, body: reading({ cannotAdd: "It is in the library at commit 8b41d07." }) } });
    render(<ReadSkillPage params={{ look: LOOK }} />);
    expect((await screen.findByText("It is in the library at commit 8b41d07.")).getAttribute("role")).toBe("status");
    expect(screen.queryByRole("button", { name: "Add to the library" })).toBeNull();
  });
});

describe("the skill's own page", () => {
  const kept = reading({ look: null, kept: { addedBy: "dev-lee", addedAt: new Date(NOW).toISOString(), on: ["example-org/example-backend"] } });

  it("asks once before Remove acts, and Keep it does nothing", async () => {
    const calls = serve({
      "GET /api/settings/skills/imported/safe-migrations": { status: 200, body: kept },
      "POST /api/settings/skills/imported/safe-migrations/remove": { status: 200, body: { ok: true } },
    });
    render(<KeptSkillPage params={{ name: "safe-migrations" }} />);
    fireEvent.click(await screen.findByRole("button", { name: "Remove from the library" }));
    fireEvent.click(screen.getByRole("button", { name: "Keep it" }));
    expect(posts(calls, "/api/settings/skills/imported/safe-migrations/remove")).toEqual([]);
    fireEvent.click(screen.getByRole("button", { name: "Remove from the library" }));
    fireEvent.click(within(screen.getByRole("group", { name: "Remove safe-migrations" })).getByRole("button", { name: "Remove" }));
    expect((await screen.findByText(/^Removed from the library\./)).getAttribute("role")).toBe("status");
    expect(posts(calls, "/api/settings/skills/imported/safe-migrations/remove")).toHaveLength(1);
  });
});

describe("Settings → Skills' imported parts", () => {
  const row: ImportedRow = {
    name: "safe-migrations",
    description: "Write a migration.",
    source: { owner: "example-org", repo: "agent-skills", path: "skills/safe-migrations", ref: "main" },
    commit: COMMIT,
    committedAt: new Date(NOW).toISOString(),
    addedBy: "dev-lee",
    addedAt: new Date(NOW).toISOString(),
    on: [],
    programs: 1,
  };

  it("lists each imported skill with its source as words and a link to its own page", () => {
    const { container } = render(<ImportedRows rows={[row]} unreadable={false} />);
    expect(screen.getByRole("link", { name: "safe-migrations" }).getAttribute("href")).toBe("/settings/skills/imported/safe-migrations");
    expect(container.textContent).toContain("From example-org/agent-skills at 8b41d07");
    expect(container.textContent).toContain("Brings a program");
  });

  it("switches one on, with its commit", () => {
    const changed = vi.fn();
    const { rerender } = render(<ImportedSwitches rows={[row]} on={[]} onChange={changed} />);
    fireEvent.click(screen.getByRole("switch"));
    expect(changed).toHaveBeenCalledWith(["safe-migrations"]);
    rerender(<ImportedSwitches rows={[row]} on={["safe-migrations"]} onChange={changed} />);
    expect(screen.getByText("On, at 8b41d07")).toBeTruthy();
  });
});

describe("the run page's words on an imported skill", () => {
  const ROLES = { author: "Opus 5.5 · Max effort", planReviewer: "Codex · High effort", codeReviewer: "Codex · High effort" };
  const base: Line = { skill: "ap-feature", owner: "autopilot", why: "default", fallback: null, rubric: "ap-feature", missed: null, ...ROLES };
  const event = (over: Partial<RunEvent>, seq: number): RunEvent => ({ v: 1, seq, ts: new Date(NOW).toISOString(), runId: "a1b2c3d4e5f6", phase: 0, kind: "run", title: "x", ...over }) as RunEvent;

  it("says the import was used, by its source and commit, once Claude Code used it", () => {
    const line: Line = { ...base, imported: [{ name: "safe-migrations", source: "example-org/agent-skills", commit: COMMIT }] };
    const before = render(<SkillLine events={[event({ skillLine: line }, 1)]} />);
    expect(before.container.textContent).not.toContain("imported");
    before.unmount();
    const { container } = render(<SkillLine events={[event({ skillLine: line }, 1), event({ phase: 2, skill: "safe-migrations" }, 2)]} />);
    expect(container.textContent).toContain("Uses the imported skill safe-migrations, from example-org/agent-skills at 8b41d07.");
  });

  it("says first, and apart, that one was left out, and why", () => {
    const line: Line = { ...base, importsLeftOut: [{ name: "safe-migrations", why: "relay" }] };
    const { container } = render(<SkillLine events={[event({ skillLine: line }, 1)]} />);
    expect(container.querySelector(".run-skill-line__missed")?.textContent).toBe(
      "The imported skill safe-migrations was left out: in this run Claude's sign-in is within the agent's reach.",
    );
  });

  it("says a default import removed before the run started as left out, as the sample's run has it", async () => {
    const events = SKILL_LINE_SAMPLES.find((one) => one.method === "GET" && one.path === "/api/runs/:id/events")!;
    const page = (await events.answer({ params: { id: "a1b2c3d4e948" }, body: null, scenario: null } as never)).body as { events: RunEvent[] };
    const { container } = render(<SkillLine events={page.events} />);
    expect(container.querySelector(".run-skill-line__missed")?.textContent).toBe(
      "The imported skill safe-migrations was left out: it was removed from the library before the run started.",
    );
    expect(container.textContent).toContain("Claude uses the repository's skill that fits, or else Autopilot's");
  });
});

describe("in sample mode", () => {
  const route = (method: string, path: string) => SKILL_IMPORT_SAMPLES.find((one) => one.method === method && one.path === path)!;

  it("reads a made-up skill from its address, and refuses another repository", async () => {
    const look = await route("POST", "/api/settings/skills/look").answer({
      body: { address: "github.com/example-org/agent-skills/tree/main/skills/api-docs" },
      params: {},
      scenario: null,
    } as never);
    expect(look.status).toBe(200);
    const read = await route("GET", "/api/settings/skills/looks/:look").answer({ params: { look: (look.body as { look: string }).look }, body: null, scenario: null } as never);
    expect(read.body).toMatchObject({ name: "api-docs", licence: { where: "none" }, counts: { programs: 1 } });
    const other = await route("POST", "/api/settings/skills/look").answer({ body: { address: "github.com/someone/else/tree/main/x" }, params: {}, scenario: null } as never);
    expect(other.status).toBe(400);
  });
});

describe("Codex's reading on Read it", () => {
  const open = (over: Partial<SkillReadingData>, routes: Parameters<typeof serve>[0] = {}) => {
    const calls = serve({ [`GET /api/settings/skills/looks/${LOOK}`]: { status: 200, body: reading(over) }, ...routes });
    const view = render(
      <ResourceProvider>
        <ReadSkillPage params={{ look: LOOK }} />
      </ResourceProvider>,
    );
    return { calls, ...view };
  };
  const card = () => screen.getByRole("heading", { level: 2, name: "Codex's reading" }).closest("section")!;

  it("says calmly when nothing reaches outside, with what the skill does and who read it", async () => {
    open({});
    await screen.findByRole("button", { name: "Add to the library" });
    expect(within(card()).getByText("Codex found nothing in this skill that reaches outside the repository.")).toBeTruthy();
    expect(within(card()).getByText("Codex read all 2 of this skill's files, and wrote what it found once.")).toBeTruthy();
    expect(within(card()).getByText("Write a migration that can run on a live table.")).toBeTruthy();
    expect(card().textContent).toContain("Read by Codex (gpt-5.6-sol) · High effort on");
  });

  it("names each way outside in amber, with its kind, where, and the line from Autopilot's copy, and still offers Add", async () => {
    open({ reading: { state: "kept", reading: AMBER } });
    await screen.findByRole("button", { name: "Add to the library" });
    expect(within(card()).getByText("This skill reaches outside the repository, in 3 ways.")).toBeTruthy();
    expect(card().querySelector(".skill-import__verdict")?.hasAttribute("data-outside")).toBe(true);
    const ways = [...card().querySelectorAll(".skill-import__reaches > li")];
    expect(ways.map((way) => way.querySelector(".skill-import__kind")?.textContent)).toEqual(["An address outside the repository", "A credential", "A check skipped or weakened"]);
    expect(ways[0]!.textContent).toContain("SKILL.md, line 8");
    expect([...ways[0]!.querySelectorAll("code")].map((code) => code.textContent)).toEqual(["See https://example.com/guide", "echo checking"]);
    // An address in a line is text, never a link.
    expect(card().querySelector("a")).toBeNull();
    expect(card().textContent).toContain("Codex did not read: assets/logo.png (not text). Read these yourself.");
    expect(card().textContent).toContain("Codex read 2 of this skill's 3 files, and wrote what it found once.");
  });

  it("says a skill not read yet is not read yet, offers to ask, and offers no Add", async () => {
    open({ reading: { state: "none" } });
    expect(await screen.findByText("Codex has not read this skill yet.")).toBeTruthy();
    expect(screen.queryByText(/added before Codex read skills/)).toBeNull();
    expect(screen.getByRole("button", { name: "Ask Codex to read it" })).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Add to the library" })).toBeNull();
  });

  it("waits while Codex reads: no Add", async () => {
    open({ reading: { state: "reading", since: new Date(NOW).toISOString() } });
    expect((await within(await screen.findByRole("heading", { level: 2, name: "Codex's reading" }).then((h) => h.closest("section")!)).findByText(/Codex is reading it/)).textContent).toContain(
      "This page fills in by itself.",
    );
    expect(screen.queryByRole("button", { name: "Add to the library" })).toBeNull();
    expect(screen.getByText("Add waits for Codex's reading.")).toBeTruthy();
  });

  it("says why it failed and offers to ask again, with no Add", async () => {
    const { calls } = open(
      { reading: { state: "failed", why: "Codex gave no answer in 15 minutes." } },
      { [`POST /api/settings/skills/copies/${"2".repeat(64)}/read`]: { status: 200, body: { ok: true } } },
    );
    expect(await screen.findByText("Codex gave no answer in 15 minutes.")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Add to the library" })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Ask Codex again" }));
    await waitFor(() => expect(calls.some((call) => call.method === "POST" && call.url === `/api/settings/skills/copies/${"2".repeat(64)}/read`)).toBe(true));
  });
});

describe("Codex's reading on the skill's own page", () => {
  it("offers a skill added before readings a reading, and says it stays usable", async () => {
    const calls = serve({
      "GET /api/settings/skills/imported/safe-migrations": {
        status: 200,
        body: reading({ look: null, reading: { state: "none" }, kept: { addedBy: "dev-lee", addedAt: new Date(NOW).toISOString(), on: [] } }),
      },
      [`POST /api/settings/skills/copies/${"2".repeat(64)}/read`]: { status: 200, body: { ok: true } },
    });
    render(<KeptSkillPage params={{ name: "safe-migrations" }} />);
    expect(await screen.findByText("Codex has not read this skill: it was added before Codex read skills. It stays usable as it is.")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Ask Codex to read it" }));
    await waitFor(() => expect(calls.some((call) => call.method === "POST" && call.url.endsWith("/read"))).toBe(true));
  });
});

describe("the library's row", () => {
  it("marks an imported skill whose reading names a way outside", () => {
    const row: ImportedRow = {
      name: "flaky-tests",
      description: "x",
      source: { owner: "example-org", repo: "agent-skills", path: "skills/flaky-tests", ref: "main" },
      commit: COMMIT,
      committedAt: new Date(NOW).toISOString(),
      addedBy: "dev-lee",
      addedAt: new Date(NOW).toISOString(),
      on: [],
      programs: 0,
      reaches: 3,
    };
    const { rerender } = render(<ImportedRows rows={[row]} unreadable={false} />);
    expect(screen.getByText("Reaches outside")).toBeTruthy();
    rerender(<ImportedRows rows={[{ ...row, reaches: 0 }]} unreadable={false} />);
    expect(screen.queryByText("Reaches outside")).toBeNull();
  });
});

describe("a folder of several skills", () => {
  const ROW = { name: "api-docs", description: "Keep the API reference in step.", files: 2, programs: 1, why: null, noName: false, inLibrary: null, warnings: [] };
  const listing = (over: Partial<SkillListing> = {}): SkillListing => ({
    owner: "example-org",
    repo: "agent-skills",
    path: "",
    ref: null,
    commit: COMMIT,
    committedAt: new Date(NOW).toISOString(),
    found: 4,
    skills: [
      { ...ROW, path: "skills/api-docs" },
      { ...ROW, path: "skills/safe-migrations", name: "safe-migrations", programs: 0, files: 1, inLibrary: { name: "safe-migrations", commit: COMMIT } },
      { ...ROW, path: "skills/test-data", name: null, description: null, files: 0, programs: 0, why: "This folder holds 1840 KB. A skill may hold at most 1 MB in all." },
      { ...ROW, path: "skills/plain", name: null, description: null, noName: true, warnings: [] },
      { ...ROW, path: "skills/pdf", name: "pdf", warnings: ["example-org/web has a skill named pdf, so this one could not be switched on there."] },
    ],
    withoutSignIn: false,
    plugin: false,
    shelf: false,
    lookedFor: null,
    ...over,
  });
  const lookFor = async (address: string) => {
    fireEvent.change(screen.getByRole("textbox", { name: "Its address on GitHub" }), { target: { value: address } });
    fireEvent.click(screen.getByRole("button", { name: "Look" }));
  };

  it("lists each skill as drawn: its name and line as text, files, a program, in the library, a greyed one and amber words", async () => {
    serve({ "POST /api/settings/skills/look": { status: 200, body: { listing: listing() } } });
    const { container } = render(<AddSkillPage params={{}} />);
    await lookFor("github.com/example-org/agent-skills");
    expect((await screen.findByRole("heading", { name: "5 skills in example-org/agent-skills" })).tagName).toBe("H2");
    expect(container.textContent).toContain("At 8b41d07");
    expect(container.textContent).toContain("its newest commit. Pick one to read it before it is added.");
    const rows = [...container.querySelectorAll(".skill-import__found > li")];
    expect(rows[0]!.textContent).toContain("Keep the API reference in step.");
    expect(rows[0]!.textContent).toContain("2 files, one a program the agent may run");
    expect(within(rows[1] as HTMLElement).getByText("In the library at 8b41d07")).toBeTruthy();
    // Greyed with the reason, and no Read it.
    expect(rows[2]!.getAttribute("data-greyed")).toBe("true");
    expect(rows[2]!.textContent).toContain("A skill may hold at most 1 MB in all.");
    expect(within(rows[2] as HTMLElement).queryByRole("button")).toBeNull();
    // No name: amber, and no Read it.
    expect(within(rows[3] as HTMLElement).getByText("Its SKILL.md has no name").className).toBe("skill-import__warn");
    expect(within(rows[3] as HTMLElement).queryByRole("button")).toBeNull();
    expect(within(rows[4] as HTMLElement).getByText(/example-org\/web has a skill named pdf/).className).toBe("skill-import__warn");
    expect(screen.getAllByRole("button", { name: /^Read / })).toHaveLength(3);
    // Nothing from outside is a link.
    expect([...container.querySelectorAll(".skill-import__found a")]).toHaveLength(0);
  });

  it("Read it sends the address with that folder and the listing's commit, and opens its reading", async () => {
    const calls = serve({ "POST /api/settings/skills/look": [{ status: 200, body: { listing: listing() } }, { status: 200, body: { look: LOOK } }] });
    render(<AddSkillPage params={{}} />);
    await lookFor("github.com/example-org/agent-skills");
    fireEvent.click(await screen.findByRole("button", { name: "Read api-docs" }));
    await waitFor(() => expect(window.location.pathname).toBe(`/settings/skills/add/${LOOK}`));
    expect(posts(calls, "/api/settings/skills/look")[1]).toEqual({ address: "github.com/example-org/agent-skills", pick: { path: "skills/api-docs", commit: COMMIT } });
  });

  it("says when more were found, when top blocks were not read, a plugin's line, and the shelf's lines", async () => {
    serve({
      "POST /api/settings/skills/look": {
        status: 200,
        body: { listing: listing({ found: 75, withoutSignIn: true, plugin: true, shelf: true, lookedFor: { name: "pdf-tools", count: 0 }, ref: "v2" }) },
      },
    });
    const { container } = render(<AddSkillPage params={{}} />);
    await lookFor("skills.sh/example-org/agent-skills/pdf-tools");
    await screen.findByText(/75 skills were found here/);
    expect(container.textContent).toContain("Read without GitHub's sign-in, so what each skill is for is not shown here. Read it shows everything.");
    expect(container.textContent).toContain("Only skills are listed. A plugin's commands, hooks and servers are not imported.");
    expect(container.textContent).toContain("Read from github.com/example-org/agent-skills, the repository this skills.sh address names.");
    expect(container.textContent).toContain("The skills.sh address names a skill called pdf-tools. None listed here has that name.");
    expect(container.textContent).not.toContain("its newest commit");
  });

  it("a skills.sh address that leads to one skill opens Read it, which says which repository it read", async () => {
    serve({
      "POST /api/settings/skills/look": { status: 200, body: { look: LOOK, shelf: true } },
      [`GET /api/settings/skills/looks/${LOOK}`]: { status: 200, body: reading() },
    });
    render(<AddSkillPage params={{}} />);
    await lookFor("skills.sh/example-org/agent-skills/safe-migrations");
    await waitFor(() => expect(window.location.search).toBe("?via=skills.sh"));
    cleanup();
    const { container } = render(<ReadSkillPage params={{ look: LOOK }} />);
    await screen.findByRole("button", { name: "Add to the library" });
    expect(container.textContent).toContain("Read from github.com/example-org/agent-skills, the repository this skills.sh address names.");
  });

  it("the sample lists six skills, and its skills.sh address goes straight to Read it", async () => {
    const route = SKILL_IMPORT_SAMPLES.find((one) => one.method === "POST" && one.path === "/api/settings/skills/look")!;
    const listed = (await route.answer({ body: { address: "github.com/example-org/agent-skills" }, params: {}, scenario: null } as never)) as { body: { listing: SkillListing } };
    expect(listed.body.listing.skills).toHaveLength(6);
    expect(listed.body.listing.skills.filter((one) => one.why !== null)).toHaveLength(1);
    expect(listed.body.listing.skills.filter((one) => one.programs > 0).length).toBeGreaterThan(0);
    expect(listed.body.listing.skills.filter((one) => one.inLibrary !== null).length).toBeGreaterThan(0);
    expect(listed.body.listing.skills.filter((one) => one.warnings.length > 0)).toHaveLength(1);
    const shelf = (await route.answer({ body: { address: "skills.sh/example-org/agent-skills/flaky-tests" }, params: {}, scenario: null } as never)) as { body: { look: string; shelf: boolean } };
    expect(shelf.body).toEqual({ look: "d".repeat(64), shelf: true });
    const picked = (await route.answer({ body: { address: "github.com/example-org/agent-skills", pick: { path: "skills/ui-review", commit: listed.body.listing.commit } }, params: {}, scenario: null } as never)) as {
      status: number;
    };
    expect(picked.status).toBe(200);
  });
});
