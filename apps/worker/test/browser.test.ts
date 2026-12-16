import { chmodSync, chownSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { SCREENSHOT_LIMITS, readScreenshots, type RunEvent, type RunInput, type Screenshot } from "@autopilot/core";
import { readShotName, pageNameOf, plainName, shotFile } from "../src/browser/names";
import { Findings, readOptions, windowHeight } from "../src/browser/options";
import { pngSize } from "../src/browser/png";
import { claudeArgs, claudeEnv } from "../src/claude";
import { checkRunInput, controlClient } from "../src/control";
import { exec } from "../src/exec";
import { RunLog } from "../src/log";
import { agentPrompt, browserSection, pullBody } from "../src/prompt";
import type { StepKit } from "../src/steps/kit";
import { SCREENSHOTS_DIR, saveScreenshots } from "../src/steps/screenshots";
import { png } from "./png";

/**
 * A web run's browser: the names autopilot-browser gives its pictures, how it reads its
 * arguments, how Claude Code is told about it and given the folder, and how the runner uploads
 * what the agent saved there. The browser itself is tried in the worker image
 * (docs/claude-code-headless.md).
 */

const INPUT: RunInput = {
  runId: "0123456789ab",
  issue: {
    id: "issue-1",
    key: "ENG-617",
    title: "Invite landing page",
    description: "Show the project on the invite page. Screenshots at 375, 768 and 1440.",
    url: "https://linear.app/acme/issue/ENG-617",
  },
  repo: {
    owner: "acme",
    name: "site",
    cloneUrl: "https://github.com/acme/site.git",
    defaultBranch: "main",
  },
  branch: "autopilot/eng-617-invite-landing-page",
  github: { token: "ghs_x", expiresAt: "2030-01-01T00:00:00Z" },
  author: { name: "bot", email: "bot@example.com" },
};

describe("a screenshot's name", () => {
  it("says the page and the width it was taken at", () => {
    expect(readShotName("invite-landing-375.png")).toEqual({ page: "invite-landing", width: 375 });
    expect(readShotName("home_1440px.PNG")).toEqual({ page: "home", width: 1440 });
    expect(readShotName("join.png")).toEqual({ page: "join", width: null });
    // A number too large for a width is part of the page's name.
    expect(readShotName("order-123456.png")).toEqual({ page: "order-123456", width: null });
  });

  it("takes plain names ending in .png and nothing else", () => {
    for (const name of [".hidden.png", "-375.png", "a b.png", "page.jpg", "../x.png", "x.png.txt", `${"a".repeat(101)}.png`]) {
      expect(readShotName(name), name).toBeNull();
    }
  });

  it("is made from the page's address, a single-page app's route included", () => {
    expect(pageNameOf("http://localhost:3000/j/abc123")).toBe("j-abc123");
    expect(pageNameOf("http://localhost:3000/")).toBe("home");
    expect(pageNameOf("http://localhost:3000/#/settings/profile?tab=1")).toBe("settings-profile");
    expect(pageNameOf("file:///tmp/page/Invite.html")).toBe("invite");
    expect(plainName("  Invite Landing!! ")).toBe("invite-landing");
    expect(shotFile("invite-landing", 768)).toBe("invite-landing-768.png");
    expect(readShotName(shotFile(pageNameOf("http://localhost:3000/j/abc"), 375))).toEqual({ page: "j-abc", width: 375 });
  });
});

describe("a PNG's size", () => {
  it("is read from a whole file only", () => {
    const whole = png(375, 20);
    expect(pngSize(whole)).toEqual({ width: 375, height: 20 });
    expect(pngSize(whole.subarray(0, whole.length - 1))).toBeNull();
    expect(pngSize(Buffer.from("<html>not a picture</html>".padEnd(60)))).toBeNull();
    const jpeg = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff]), whole.subarray(3)]);
    expect(pngSize(jpeg)).toBeNull();
  });
});

describe("autopilot-browser's arguments", () => {
  const env = { AUTOPILOT_SCREENSHOTS: "/work/agent/screenshots" };

  it("opens the page at the three usual widths, in the screenshots folder, by default", () => {
    expect(readOptions(["localhost:3000/j/abc"], env)).toEqual({
      url: "http://localhost:3000/j/abc",
      widths: [375, 768, 1440],
      page: "j-abc",
      out: "/work/agent/screenshots",
      timeoutMs: 60_000,
      waitFor: null,
      waitMs: 300,
      height: null,
      maxHeight: 10_000,
    });
  });

  it("takes the widths a ticket names, a name, and the rest", () => {
    const options = readOptions(
      ["http://localhost:5173/", "--widths", "390, 1280px,390", "--name=Invite Landing", "--wait-for", "main h1", "--timeout", "120"],
      env,
    );
    expect(options).toMatchObject({ widths: [390, 1280], page: "invite-landing", waitFor: "main h1", timeoutMs: 120_000 });
  });

  it("says what is wrong", () => {
    expect(readOptions([], env)).toBe("give the address of the page");
    expect(readOptions(["a", "b"], env)).toMatch(/one address at a time/);
    expect(readOptions(["x", "--widths", "100"], env)).toMatch(/--widths takes widths from 200 to 3840/);
    expect(readOptions(["x", "--colour", "red"], env)).toBe("unknown option --colour");
    expect(readOptions(["x", "--wait"], env)).toBe("--wait needs a value");
    expect(readOptions(["javascript:alert(1)"], env)).toBe("the address must be http, https or file");
    expect(readOptions(["x"], {})).toMatch(/AUTOPILOT_SCREENSHOTS/);
    expect(readOptions(["--help"], env)).toBe("help");
  });

  it("gives a phone, a tablet and a laptop their own window heights", () => {
    expect([375, 768, 1440].map(windowHeight)).toEqual([812, 1024, 900]);
  });

  it("says each console error once, with the widths it came at when not all", () => {
    const found = new Findings();
    found.add("Invite lookup failed: 404", 375);
    found.add("Invite lookup failed:   404", 768);
    found.add("Only on the phone", 375);
    expect(found.lines([375, 768])).toEqual(["Invite lookup failed: 404", "Only on the phone (at 375 px)"]);
    for (let i = 0; i < 25; i++) found.add(`error ${i}`, 375);
    expect(found.lines([375, 768]).at(-1)).toBe("… and 7 more");
  });
});

describe("Claude Code's browser", () => {
  it("names the screenshots folder with --add-dir, so that Read may open what is saved there", () => {
    const args = claudeArgs({ session: true, dirs: ["/work/agent/screenshots"] });
    const at = args.indexOf("--add-dir");
    expect(args.slice(at, at + 2)).toEqual(["--add-dir", "/work/agent/screenshots"]);
    // The rest are the session's own flags, unchanged.
    expect(args.filter((_, i) => i !== at && i !== at + 1)).toEqual(claudeArgs({ session: true }));
    expect(claudeArgs({ session: true })).not.toContain("--add-dir");
  });

  it("lets Claude Code read a read-only folder without asking, and change nothing in it", () => {
    const args = claudeArgs({ session: true, dirs: ["/work/agent/screenshots"], readOnlyDirs: ["/home/agent/.claude/skills"] });
    expect(args.filter((arg, i) => args[i - 1] === "--add-dir")).toEqual(["/work/agent/screenshots", "/home/agent/.claude/skills"]);
    const denied = args[args.indexOf("--disallowedTools") + 1]!.split(",");
    // Claude Code's own syntax for a path from the filesystem's root: two slashes.
    expect(denied).toContain("Edit(//home/agent/.claude/skills/**)");
    expect(denied).not.toContain("Edit(//work/agent/screenshots/**)");
    // Nothing is allowed for it: reading a working folder needs no rule.
    expect(args[args.indexOf("--allowedTools") + 1]).not.toContain("skills");
    // A path that would not stand in a rule as it is gives neither the folder nor the rule.
    const odd = claudeArgs({ session: true, readOnlyDirs: ["relative/skills", "/home/a b/skills", "/x)/**"] });
    expect(odd).not.toContain("--add-dir");
    expect(odd).toEqual(claudeArgs({ session: true }));
  });

  it("tells its commands where the browser and the folder are, and nothing about them otherwise", () => {
    const base = { home: "/home/agent", path: "/usr/bin" };
    const env = claudeEnv({ ...base, browser: { dir: "/opt/autopilot/browser", screenshots: "/work/agent/screenshots" } });
    expect(env).toMatchObject({
      AUTOPILOT_SCREENSHOTS: "/work/agent/screenshots",
      PLAYWRIGHT_BROWSERS_PATH: "/opt/autopilot/browser/browsers",
      NODE_PATH: "/opt/autopilot/browser/node_modules",
    });
    const without = claudeEnv(base);
    for (const name of ["AUTOPILOT_SCREENSHOTS", "PLAYWRIGHT_BROWSERS_PATH", "NODE_PATH"]) expect(without).not.toHaveProperty(name);
  });

  it("is explained in the web app's prompt: look at the pages, never sign in, say what could not be seen", () => {
    const prompt = agentPrompt(INPUT, "mark", [], { session: true, browser: { screenshots: "/work/agent/screenshots" } });
    for (const part of [
      "Seeing the page",
      "autopilot-browser <address of the page>",
      "375, 768 and 1440 px wide in /work/agent/screenshots",
      "Look at every screenshot with the Read tool",
      'require("playwright")',
      "placeholder values on the command line: never in a file, never real ones",
      "`page.route` can answer the page's requests with made-up data",
      "Never sign in anywhere",
      "at most 12",
      "If you could not see a page you changed, delete its screenshots and say why in checks",
      "also look at the page in the browser",
      "Also name the pages you looked at in the browser",
    ]) {
      expect(prompt).toContain(part);
    }
    expect(prompt.indexOf("Seeing the page")).toBeLessThan(prompt.indexOf("When you finish, report"));
  });

  it("is said to be of no use for the mobile app, and not mentioned for the backend", () => {
    const mobile = agentPrompt({ ...INPUT, repo: { ...INPUT.repo, name: "app" } }, "mark", [], {
      session: true,
      browser: "mobile",
    });
    expect(mobile).toContain("the browser in this container cannot show it");
    expect(mobile).not.toContain("autopilot-browser");
    expect(mobile).not.toContain("Also name the pages you looked at");
    const backend = agentPrompt({ ...INPUT, repo: { ...INPUT.repo, name: "api" } }, "mark", [], { session: true });
    // The ticket asks for screenshots: the backend's prompt says nothing more of them, nor of a browser.
    for (const part of ["Seeing the page", "autopilot-browser", "the browser", "Read tool", "\n\nScreenshots\n"]) {
      expect(backend).not.toContain(part);
    }
    expect(browserSection("mobile")).toMatch(/^\n\nScreenshots\n\n- This repository is the mobile app/);
  });
});

describe("the pull request's screenshots", () => {
  const report = { outcome: "done" as const, summary: "Showed the project on the invite page.", checks: "npm test: passed", questions: [] };
  const review = { ran: false as const, reason: "Codex reviews it once its checks have run." };
  const clean = (text: string) => text;
  const shots: Screenshot[] = [
    { n: 1, page: "invite-landing", width: 375, imageWidth: 375, imageHeight: 1444, bytes: 20_663 },
    { n: 2, page: "invite-landing", width: 768, imageWidth: 768, imageHeight: 1024, bytes: 22_410 },
    { n: 3, page: "invite-landing", width: 1440, imageWidth: 1440, imageHeight: 900, bytes: 23_255 },
  ];

  it("lists each by page and width, and links to the run page, where they show", () => {
    const runPage = "https://autopilot.example.com/run/ENG-617";
    const body = pullBody({ ...INPUT, runPage }, report, review, clean, [], shots);
    const section = body.slice(body.indexOf("## Screenshots"), body.indexOf("## Ticket"));
    expect(section).toContain(`Its 3 screenshots are on [the ticket's run page](${runPage}) in Autopilot, for 30 days`);
    expect(section).toContain("- `invite-landing` at 375 px\n- `invite-landing` at 768 px\n- `invite-landing` at 1440 px");
    // The pictures are private: GitHub could not load them, so none is in the body.
    expect(body).not.toMatch(/!\[|<img|amazonaws/);
    expect(body.indexOf("## Checks")).toBeLessThan(body.indexOf("## Screenshots"));
  });

  it("says where they are without a link when the run does not know the page, and has no section without them", () => {
    const one = pullBody(INPUT, report, review, clean, [], shots.slice(0, 1));
    expect(one).toContain("Its screenshot is on the ticket's run page in Autopilot");
    expect(pullBody(INPUT, report, review, clean, [])).not.toContain("## Screenshots");
  });

  it("takes the run page's address only as the control function writes it", () => {
    const sent = (runPage: unknown) =>
      checkRunInput(JSON.parse(JSON.stringify({ ...INPUT, runPage, branch: INPUT.branch }))).runPage;
    expect(sent("https://autopilot.example.com/run/ENG-617")).toBe("https://autopilot.example.com/run/ENG-617");
    for (const wrong of [
      "http://autopilot.example.com/run/ENG-617",
      "https://autopilot.example.com/run/ENG-618",
      "https://autopilot.example.com/run/ENG-617?x=1",
      "https://autopilot.example.com/run/ENG-617)](https://evil.example.com",
      "https://user@autopilot.example.com/run/ENG-617",
      42,
    ]) {
      expect(sent(wrong), String(wrong)).toBeUndefined();
    }
  });
});

describe("asking for the screenshots' upload addresses", () => {
  const S3 = "https://autopilot-bucket.s3.us-east-1.amazonaws.com/transcripts/screenshots/0123456789ab";
  const client = (answer: unknown, status = 200) => {
    const asked: unknown[] = [];
    const fetchImpl = (async (url: string, init: { body?: unknown }) => {
      asked.push({ url, body: JSON.parse(String(init.body)) });
      return new Response(JSON.stringify(answer), { status, headers: { "content-type": "application/json" } });
    }) as typeof fetch;
    return { asked, control: controlClient("https://control.example.com", "run-token", { fetchImpl, sleep: async () => {} }) };
  };

  it("asks once for all of them, and takes S3 addresses for exactly those", async () => {
    const { asked, control } = client({
      contentType: "image/png",
      uploads: [
        { n: 1, url: `${S3}/1.png?X-Amz-Signature=a` },
        { n: 2, url: `${S3}/2.png?X-Amz-Signature=b` },
      ],
    });
    const urls = await control.screenshotUrls([
      { n: 1, bytes: 100 },
      { n: 2, bytes: 200 },
    ]);
    expect(urls).toEqual([`${S3}/1.png?X-Amz-Signature=a`, `${S3}/2.png?X-Amz-Signature=b`]);
    expect(asked).toEqual([
      { url: "https://control.example.com/runs/screenshots", body: { shots: [{ n: 1, bytes: 100 }, { n: 2, bytes: 200 }] } },
    ]);
  });

  it("takes nothing that is not that: another host, a missing number, a refusal", async () => {
    const shots = [{ n: 1, bytes: 100 }];
    expect(await client({ uploads: [{ n: 1, url: "https://evil.example.com/1.png" }] }).control.screenshotUrls(shots)).toBeNull();
    expect(await client({ uploads: [{ n: 2, url: `${S3}/2.png` }] }).control.screenshotUrls(shots)).toBeNull();
    expect(await client({ uploads: [] }).control.screenshotUrls(shots)).toBeNull();
    expect(await client({ error: "this run has ended" }, 409).control.screenshotUrls(shots)).toBeNull();
  });
});

describe("the runner's upload of the screenshots", () => {
  let root: string;
  let folder: string;
  beforeEach(() => {
    root = mkdtempSync(path.join(tmpdir(), "autopilot-shots-"));
    folder = path.join(root, SCREENSHOTS_DIR);
    mkdirSync(folder);
  });
  afterEach(() => rmSync(root, { recursive: true, force: true }));

  interface Upload {
    url: string;
    type: string;
    bytes: number;
  }

  /** The step's kit, with the control function and S3 as fakes. `urls` answers each ask. */
  function kitFor(options: { urls?: (shots: readonly { n: number; bytes: number }[]) => string[] | null; status?: (url: string) => number } = {}) {
    const events: RunEvent[] = [];
    const asked: (readonly { n: number; bytes: number }[])[] = [];
    const uploads: Upload[] = [];
    const log = new RunLog(Date.now, () => undefined);
    log.addSecret("sk-ant-oat01-secret-value");
    const urls = options.urls ?? ((shots) => shots.map((shot) => `https://bucket.s3.amazonaws.com/${shot.n}.png?signed`));
    const kit = {
      ctx: {
        log,
        exec,
        path: process.env.PATH ?? "",
        agent: { uid: undefined, gid: undefined, home: root },
        control: {
          screenshotUrls: async (shots: readonly { n: number; bytes: number }[]) => {
            asked.push(shots);
            return urls(shots);
          },
        },
      },
      events: { emit: (event: RunEvent) => events.push(event) },
      within: (ms: number) => ms,
      describe: (error: unknown) => (error instanceof Error ? error.message : String(error)),
    } as unknown as StepKit;
    const put = async (url: string, init: { headers: Record<string, string>; body: Buffer }) => {
      uploads.push({ url, type: init.headers["content-type"]!, bytes: init.body.length });
      const status = options.status?.(url) ?? 200;
      return { ok: status < 300, status };
    };
    return { kit, events, asked, uploads, put };
  }

  it("uploads each PNG by page, then width, after one ask for all their addresses, and says so", async () => {
    writeFileSync(path.join(folder, "invite-landing-1440.png"), png(1440, 30));
    writeFileSync(path.join(folder, "invite-landing-375.png"), png(375, 80));
    writeFileSync(path.join(folder, "invite-landing-768.png"), png(768, 40));
    writeFileSync(path.join(folder, "about.png"), png(500, 10));
    const { kit, events, asked, uploads, put } = kitFor();

    const saved = await saveScreenshots(kit, folder, put);

    expect(saved.leftOut).toEqual([]);
    expect(saved.shots.map((shot) => [shot.n, shot.page, shot.width, shot.imageWidth, shot.imageHeight])).toEqual([
      [1, "about", 500, 500, 10],
      [2, "invite-landing", 375, 375, 80],
      [3, "invite-landing", 768, 768, 40],
      [4, "invite-landing", 1440, 1440, 30],
    ]);
    expect(asked).toEqual([saved.shots.map((shot) => ({ n: shot.n, bytes: shot.bytes }))]);
    expect(uploads.map((upload) => upload.url)).toEqual([1, 2, 3, 4].map((n) => `https://bucket.s3.amazonaws.com/${n}.png?signed`));
    expect(uploads.every((upload) => upload.type === "image/png")).toBe(true);
    expect(uploads.map((upload) => upload.bytes)).toEqual(saved.shots.map((shot) => shot.bytes));

    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({ kind: "run", title: "Saved 4 screenshots", shots: saved.shots });
    expect(readScreenshots(events[0]!.shots)).toEqual(saved.shots);
    // The upload addresses are credentials for a few minutes: never on the screen or in the log.
    expect(JSON.stringify(events)).not.toContain("signed");
    expect((kit.ctx.log as RunLog).tail(10_000)).not.toContain("signed");
  });

  it("leaves out what is not a whole PNG of a plain file, within the limits, and says why", async () => {
    writeFileSync(path.join(folder, "home-375.png"), png(375, 20));
    writeFileSync(path.join(folder, "notes.txt"), "not a picture");
    writeFileSync(path.join(folder, "cut-375.png"), png(375, 20).subarray(0, 50));
    writeFileSync(path.join(folder, "fake-375.png"), "<html></html>".padEnd(80));
    writeFileSync(path.join(folder, "huge-375.png"), Buffer.concat([png(375, 20), Buffer.alloc(SCREENSHOT_LIMITS.bytes)]));
    mkdirSync(path.join(folder, "nested-375.png"));
    symlinkSync("/etc/hosts", path.join(folder, "hosts-375.png"));
    writeFileSync(path.join(folder, "weird name.png"), png(10, 10));
    const { kit, events, uploads, put } = kitFor();

    const saved = await saveScreenshots(kit, folder, put);

    expect(saved.shots.map((shot) => shot.page)).toEqual(["home"]);
    expect(uploads).toHaveLength(1);
    expect([...saved.leftOut].sort()).toEqual(
      [
        "cut-375.png: not a whole PNG file",
        "fake-375.png: not a whole PNG file",
        "hosts-375.png: not a plain file",
        "huge-375.png: over 5 MB",
        "nested-375.png: not a plain file",
        "notes.txt: not a .png file with a plain name",
      ].sort(),
    );
    // A name of any characters is the agent's to choose: it is not repeated.
    expect(saved.leftOut.join("\n")).not.toContain("weird");
    expect(events[0]).toMatchObject({ title: "Saved 1 screenshot" });
    expect(events[0]!.note).toContain("Left out: ");
  });

  it("uploads at most twelve", async () => {
    for (let i = 1; i <= 14; i++) writeFileSync(path.join(folder, `page${String(i).padStart(2, "0")}-375.png`), png(375, 5));
    const { kit, uploads, put } = kitFor();
    const saved = await saveScreenshots(kit, folder, put);
    expect(saved.shots).toHaveLength(SCREENSHOT_LIMITS.count);
    expect(uploads).toHaveLength(SCREENSHOT_LIMITS.count);
    expect(saved.leftOut).toEqual(["page13-375.png: more than 12 screenshots", "page14-375.png: more than 12 screenshots"]);
  });

  it("goes on past an upload S3 refused, and keeps the others' numbers", async () => {
    for (const width of [375, 768, 1440]) writeFileSync(path.join(folder, `home-${width}.png`), png(width, 5));
    const { kit, events, put } = kitFor({ status: (url) => (url.includes("/2.png") ? 403 : 200) });
    const saved = await saveScreenshots(kit, folder, put);
    expect(saved.shots.map((shot) => [shot.n, shot.width])).toEqual([
      [1, 375],
      [3, 1440],
    ]);
    expect(saved.leftOut).toEqual(["home-768.png: S3 answered 403"]);
    expect(readScreenshots(events[0]!.shots)).toEqual(saved.shots);
  });

  it("says the screenshots were not saved when there is nowhere to upload them", async () => {
    writeFileSync(path.join(folder, "home-375.png"), png(375, 5));
    const { kit, events, uploads, put } = kitFor({ urls: () => null });
    const saved = await saveScreenshots(kit, folder, put);
    expect(saved.shots).toEqual([]);
    expect(uploads).toEqual([]);
    expect(events).toEqual([
      expect.objectContaining({ title: "The screenshots were not saved", bad: true, note: "the control function gave no addresses to upload them to" }),
    ]);
  });

  it("says nothing when the agent saved none, and follows no folder swapped for a link", async () => {
    const empty = kitFor();
    expect(await saveScreenshots(empty.kit, folder, empty.put)).toEqual({ shots: [], leftOut: [] });
    expect(empty.events).toEqual([]);
    expect(empty.asked).toEqual([]);

    const elsewhere = path.join(root, "elsewhere");
    mkdirSync(elsewhere);
    writeFileSync(path.join(elsewhere, "home-375.png"), png(375, 5));
    rmSync(folder, { recursive: true });
    symlinkSync(elsewhere, folder);
    const swapped = kitFor();
    const saved = await saveScreenshots(swapped.kit, folder, swapped.put);
    expect(saved).toEqual({ shots: [], leftOut: ["screenshots: not a folder any more"] });
    expect(swapped.uploads).toEqual([]);
  });

  it("does not show a page's name that looks like a credential", async () => {
    writeFileSync(path.join(folder, "sk-ant-oat01-secret-value-375.png"), png(375, 5));
    const { kit, events, put } = kitFor();
    const saved = await saveScreenshots(kit, folder, put);
    expect(saved.shots.map((shot) => shot.page)).toEqual(["page"]);
    expect(JSON.stringify(events)).not.toContain("secret-value");
  });
});

/**
 * In the worker image only, where CI runs these tests again as root (see build-and-test): the
 * pinned Chromium itself, started by autopilot-browser as a user without privileges. Not as the
 * agent: the runner's tests, which run alongside, end every process of the agent's (stopUser).
 * The image build starts Chromium as the agent itself.
 */
const IN_IMAGE = existsSync("/usr/local/bin/autopilot-browser");
const NOBODY = 65_534;
const AS_USER = process.getuid?.() === 0 ? NOBODY : undefined;

describe.runIf(IN_IMAGE)("the browser in the worker image", () => {
  it("saves a page at the three widths, as a user without privileges, and says what went wrong in it", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "autopilot-page-"));
    try {
      chmodSync(dir, 0o755);
      writeFileSync(
        path.join(dir, "invite.html"),
        `<!doctype html><title>Invite</title><h1 style="height:2000px">You're invited</h1>
        <script>console.error("Invite lookup failed: 404")</script>`,
      );
      const out = path.join(dir, "shots");
      mkdirSync(out);
      if (AS_USER !== undefined) chownSync(out, AS_USER, AS_USER);
      const run = await exec("autopilot-browser", [`file://${dir}/invite.html`, "--out", out], {
        uid: AS_USER,
        gid: AS_USER,
        env: { PATH: process.env.PATH ?? "", HOME: "/tmp" },
        timeoutMs: 180_000,
      });
      expect(run.code, `signal ${run.signal}\n${run.stdout}${run.stderr}`).toBe(0);
      expect(run.stdout).toMatch(/in Chromium \d+\./);
      expect(run.stdout).toContain("Console errors:\n  Invite lookup failed: 404");
      expect(readdirSync(out).sort()).toEqual(["invite-1440.png", "invite-375.png", "invite-768.png"]);
      // The whole page, not the window: it is 2000 px tall and more.
      const size = pngSize(readFileSync(path.join(out, "invite-375.png")));
      expect(size?.width).toBe(375);
      expect(size?.height).toBeGreaterThan(2000);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 200_000);
});

