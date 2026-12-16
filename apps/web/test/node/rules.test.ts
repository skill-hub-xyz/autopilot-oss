/**
 * Rules that hold for the whole web app, checked against the source files themselves.
 * A stylesheet is empty when a test imports it, so the files are read from disk here.
 */
import { readFileSync, readdirSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "vite";
import { afterEach, describe, expect, it, vi } from "vitest";
import { contentSecurityPolicy } from "../../csp";
import type { Gate, Status } from "../../src/api/types";
import { gateTone, statusTone } from "../../src/lib/labels";

const web = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");

interface Source {
  file: string;
  text: string;
}

/** A picture is not text: what is in it is not read as source. */
const PICTURE = /\.(?:png|jpe?g|webp|avif|gif)$/;

function readAll(dir: string): Source[] {
  return readdirSync(path.join(web, dir), { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile() && !PICTURE.test(entry.name))
    .map((entry) => {
      const full = path.join(entry.parentPath, entry.name);
      return { file: path.relative(web, full), text: readFileSync(full, "utf8") };
    })
    .sort((a, b) => a.file.localeCompare(b.file));
}

const TOKENS = "src/styles/tokens.css";
const CLIENT = "src/api/client.ts";
const SAMPLE = "src/sample/";

const page: Source = {
  file: "index.html",
  text: readFileSync(path.join(web, "index.html"), "utf8"),
};
const sources = [...readAll("src"), page];
const styles = sources.filter(({ file }) => file.endsWith(".css"));
const code = sources.filter(({ file }) => /\.tsx?$/.test(file));

function textOf(file: string): string {
  const source = sources.find((candidate) => candidate.file === file);
  if (source === undefined) throw new Error(`${file} is not there`);
  return source.text;
}

/** Every line that matches, as "file:line: text". `allowed` lets a line through. */
function found(
  pattern: RegExp,
  among: Source[],
  allowed: (line: string, file: string) => boolean = () => false,
): string[] {
  const hits: string[] = [];
  for (const { file, text } of among) {
    text.split("\n").forEach((raw, index) => {
      const line = raw.trim();
      if (pattern.test(line) && !allowed(line, file)) hits.push(`${file}:${index + 1}: ${line}`);
    });
  }
  return hits;
}

function count(needle: string, among: Source[]): number {
  return among.reduce((total, { text }) => total + text.split(needle).length - 1, 0);
}

/** The text with every block that follows `opener` cut out, braces matched. */
function withoutBlocks(text: string, opener: string): string {
  let rest = text;
  for (;;) {
    const start = rest.indexOf(opener);
    if (start === -1) return rest;
    let depth = 0;
    let end = rest.indexOf("{", start);
    if (end === -1) return rest;
    do {
      if (rest[end] === "{") depth++;
      if (rest[end] === "}") depth--;
      end++;
    } while (depth > 0 && end < rest.length);
    rest = rest.slice(0, start) + rest.slice(end);
  }
}

describe("tokens, not literals", () => {
  const notTokens = sources.filter(({ file }) => file !== TOKENS);

  it("writes colours in the tokens file and nowhere else", () => {
    const colour = /#[0-9a-fA-F]{3,8}\b|\b(?:rgba?|hsla?|hwb|lab|lch|oklab|oklch)\(/;
    expect(found(colour, notTokens)).toEqual([]);
    const named = /:\s*(?:white|black|red|green|blue|gr[ae]y|silver|purple|orange|yellow)\b/;
    expect(found(named, styles)).toEqual([]);
  });

  it("writes pixel sizes in the tokens file and nowhere else, but for 1px borders", () => {
    const border = /^border(?:-[a-z]+)*: 1px solid [^;]*;$/;
    const onePixelBorder = (line: string, file: string) =>
      file.endsWith(".css") && border.test(line) && line.split("px").length === 2;
    expect(found(/\d*\.?\d+px\b/, notTokens, onePixelBorder)).toEqual([]);
  });

  it("has no inline styles", () => {
    // But one: a log's 256-colour and RGB colours are its own, and no token can hold them. React
    // sets them through the DOM, which the page's policy allows; the built page holds none.
    const logColour = (line: string, file: string) =>
      file === "src/components/LogText.tsx" && line === "style={look.style}";
    expect(found(/\bstyle=|\.style\b/, [...code, page], logColour)).toEqual([]);
  });

  it("uses no custom property that the tokens file does not define", () => {
    const defined = (text: string) =>
      new Set([...text.matchAll(/^\s*(--[a-z0-9-]+)\s*:/gm)].map((match) => match[1]));
    const tokens = defined(textOf(TOKENS));
    expect(tokens.size).toBeGreaterThan(50);
    // A component may set properties of its own, as the status pill does for its colours.
    const own = new Set(
      styles.filter(({ file }) => file !== TOKENS).flatMap(({ text }) => [...defined(text)]),
    );
    expect([...own]).toEqual(["--tone", "--tone-ground", "--tone-ink"]);
    const unknown: string[] = [];
    for (const { file, text } of styles) {
      for (const match of text.matchAll(/var\(\s*(--[a-z0-9-]+)/g)) {
        const name = match[1];
        if (!tokens.has(name) && !own.has(name)) unknown.push(`${file}: ${name}`);
      }
    }
    expect(unknown).toEqual([]);
  });

  it("carries the design system's values", () => {
    const tokens = textOf(TOKENS);
    const values: Record<string, string> = {
      // The design system's variables: main colour, Primary Colour Dark, focused state, SuperLight,
      // primary/30 to primary/90, section, Error/90 and Error/70.
      "--primary": "#7C3AED",
      "--primary-dark": "#2A0075",
      "--primary-light": "#C0AAE6",
      "--primary-extra-light": "#EADEFF",
      "--surface": "#FFFFFF",
      "--surface-subtle": "#F8F8F8",
      "--surface-muted": "#F5F5F5",
      "--surface-disabled": "#EEEEEE",
      // The design brief (docs/design/README.md) overrides the design system's #E6E6E6.
      "--border": "#E5E7EB",
      "--text-disabled": "#A6A6A6",
      "--text-secondary": "#626262",
      "--text-primary": "#0B0B0B",
      "--error": "#EA4435",
      "--error-strong": "#FFD4D0",
      // Its components: the destructive button, the two tags, the empty state's icon.
      "--error-ground": "#FFEDED",
      "--pending-ground": "#FAFFDD",
      "--pending-ink": "#666900",
      "--success-ground": "#CAF3D6",
      "--success-ink": "#3D632F",
      "--icon-ground": "#DECFF6",
      // Its button sizes L, S and XS, and its card.
      "--control-height-large": "48px",
      "--control-height": "40px",
      "--control-height-compact": "36px",
      "--card-head-height": "44px",
      "--radius-card": "16px",
      "--radius-card-inner": "12px",
      "--radius-control": "8px",
      "--radius-pill": "999px",
      // The sign-in screen's column.
      "--sign-in-width": "343px",
      // This app's own frame.
      "--space-xs": "4px",
      "--space-sm": "8px",
      "--space-md": "16px",
      "--space-lg": "24px",
      "--space-xl": "32px",
      "--space-xxl": "48px",
      "--sidebar-width": "240px",
      "--sidebar-width-collapsed": "64px",
      "--topbar-height": "56px",
      "--content-max-width": "1280px",
      "--row-height": "44px",
      "--dot-size": "8px",
      "--target-min": "24px",
    };
    for (const [name, value] of Object.entries(values)) {
      expect(tokens, name).toMatch(new RegExp(`^\\s*${name}:\\s*${value};`, "mi"));
    }
    // Text is set in Inter, as the design system's is; page titles in Work Sans, as the design brief
    // says; commands in the system's own monospace, which nothing has to download.
    const families = Object.fromEntries(
      [...tokens.matchAll(/^\s*(--font-[a-z]+):\s*([^;]+);/gm)].map((m) => [m[1], m[2]]),
    );
    expect(Object.keys(families)).toEqual(["--font-interface", "--font-title", "--font-code"]);
    expect(families["--font-interface"]).toMatch(/^"Inter Variable", "Inter", /);
    expect(families["--font-title"]).toMatch(/^"Work Sans Variable", "Work Sans", var\(--font-interface\)$/);
    expect(families["--font-code"]).toMatch(/^ui-monospace, /);
    // The brief's colours.
    const brief: Record<string, string> = {
      "--app-background": "#F9FAFB",
      "--tint": "#F5F3FF",
      "--tint-strong": "#EDE9FE",
      "--tint-deep": "#DECFF6",
      "--success": "#10B981",
      "--attention": "#D97706",
      "--attention-ground": "#FFFBEB",
      "--attention-line": "#FDE68A",
      "--error-text": "#B42318",
      "--success-text": "#047857",
    };
    for (const [name, value] of Object.entries(brief)) {
      expect(tokens, name).toMatch(new RegExp(`^\\s*${name}:\\s*${value};`, "mi"));
    }
  });

  it("colours the live run as the design does", () => {
    const css = textOf("src/screens/run/run.css");
    /** The declarations of the rule for exactly this selector. */
    const rule = (selector: string) => {
      const at = css.indexOf(`\n${selector} {`);
      expect(at, selector).toBeGreaterThanOrEqual(0);
      return css.slice(at, css.indexOf("}", at));
    };
    // LIVE in red beside the stream's title; a failed step's words in red.
    expect(rule(".run-live")).toContain("color: var(--error-text);");
    expect(rule(".run-live__dot")).toContain("background: var(--error);");
    expect(rule(".run-event[data-bad] .run-event__meta")).toContain("color: var(--error-text);");
    // The now bar in violet, edge to edge across the card's foot.
    const now = rule(".run-now");
    expect(now).toContain("background: var(--tint);");
    expect(now).toContain("color: var(--primary-dark);");
    expect(now).toContain("border-top: 1px solid var(--tint-strong);");
    expect(now).toContain("margin: 0 calc(-1 * var(--space-lg)) calc(-1 * var(--space-md));");
    expect(rule(".run-now__dot")).toContain("background: var(--primary);");
    // Lines added in green, taken out in red.
    expect(rule('.run-count[data-sign="add"]')).toContain("color: var(--success-text);");
    expect(rule('.run-count[data-sign="del"]')).toContain("color: var(--error-text);");
    // The card's padding is what the now bar's margins take back.
    const card = textOf("src/components/card.css");
    expect(card).toMatch(/\.ui-card \{[^}]*padding: var\(--space-md\) var\(--space-lg\);/);
  });

  it("has a colour for every tone a status or a gate can take", () => {
    const pill = textOf("src/components/status-pill.css");
    const statuses: Status[] = [
      "queued",
      "agent_working",
      "needs_you",
      "failed",
      "blocked",
      "merged",
      "cancelled",
    ];
    const gates: Gate["kind"][] = ["ready_to_merge", "questions", "blocked", "session"];
    const tones = new Set([...statuses.map(statusTone), ...gates.map(gateTone)]);
    // Grey is the colour a pill has before any tone is set.
    tones.delete("neutral");
    for (const tone of tones) expect(pill).toContain(`[data-tone="${tone}"]`);
  });
});

describe("targets", () => {
  it("makes a link in running text as tall as the smallest target", () => {
    expect(textOf("src/components/ExternalLink.tsx")).toContain('className="text-link"');
    const rule = /\.text-link \{[^}]*min-height: var\(--target-min\);/;
    expect(textOf("src/styles/base.css")).toMatch(rule);
  });
});

describe("the server", () => {
  it("is called from the client module and from nowhere else", () => {
    const calling = /\bfetch\(|XMLHttpRequest|WebSocket|EventSource|sendBeacon/;
    expect(found(calling, code, (_line, file) => file === CLIENT)).toEqual([]);
    expect(count("fetch(", code)).toBe(1);
  });

  it("is never trusted with markup", () => {
    const markup = /dangerouslySetInnerHTML|innerHTML|outerHTML|insertAdjacentHTML|srcDoc/;
    expect(found(markup, code)).toEqual([]);
    expect(found(/document\.write|\beval\(|new Function\b/, code)).toEqual([]);
  });
});

describe("the token", () => {
  it("is kept by the client module, in localStorage, under one name", () => {
    const keeping = /sessionStorage|localStorage|indexedDB|document\.cookie/;
    expect(found(keeping, code, (_line, file) => file === CLIENT)).toEqual([]);
    expect(found(/indexedDB|document\.cookie/, code)).toEqual([]);
    expect(count("window.localStorage", code)).toBe(1);
    expect(count('"autopilot.session"', code)).toBe(1);
    // A tab's own storage is named only where the client module says why it is not used:
    // the pages of one tab are not kept in step on it.
    expect(found(/sessionStorage/, code, (line) => line.startsWith("*"))).toEqual([]);
  });

  it("is not written to the console by any of the web app's code", () => {
    expect(found(/\bconsole\./, code)).toEqual([]);
  });
});

describe("sign-in", () => {
  it("names the provider in one constant", () => {
    // The screens of an area may name GitHub as a source of their data, such as GitHub
    // Actions on Runners. So may Security's made-up findings: GitHub's alerts are one of their
    // sources. Signing in, the frame and the client name it only through this.
    const names = (file: string) => /\/screens\/[a-z-]+\//.test(file) || file === "src/sample/security.ts";
    const signInSide = code.filter(({ file }) => !names(file.replaceAll("\\", "/")));
    expect(count("GitHub", signInSide)).toBe(1);
    expect(textOf(CLIENT)).toContain('export const SIGN_IN_PROVIDER = "GitHub";');
  });
});

describe("the shared code", () => {
  it("is taken from core only where it is made for a browser", () => {
    const from = /from\s+["'](@autopilot\/[^"']+)["']/g;
    const names = new Set(code.flatMap(({ text }) => [...text.matchAll(from)].map((m) => m[1])));
    for (const name of names) expect(["@autopilot/core/web", "@autopilot/core/screens"]).toContain(name);
  });
});

describe("sample data", () => {
  const app = code.filter(({ file }) => !file.startsWith(SAMPLE));

  it("is loaded by the client module alone, and only when it is asked for", () => {
    expect(found(/from\s+["'][^"']*\/sample\//, app)).toEqual([]);
    const loaded = found(/import\(\s*["'][^"']*\/sample\//, app);
    expect(loaded).toHaveLength(1);
    expect(loaded[0]).toContain(`${CLIENT}:`);
    expect(textOf(CLIENT)).toMatch(/if \(SAMPLE_DATA\) \{\s*const sample = await import\(/);
  });

  it("is made up: every address in it is on example.com", () => {
    const sample = sources.filter(({ file }) => file.startsWith(SAMPLE));
    expect(sample.length).toBeGreaterThan(0);
    const address = /https?:\/\//;
    const onExample = (line: string) => !address.test(line.replaceAll("https://example.com/", ""));
    expect(found(address, sample, onExample)).toEqual([]);
    // An email, such as a made-up person's in Linear, is on example.com too.
    const mail = /@[\w-]+\.[a-z]{2,}/;
    expect(found(mail, sample, (line) => !mail.test(line.replaceAll("@example.com", "")))).toEqual([]);
  });
});

describe("other hosts", () => {
  // The one other host a page may show something from is in csp.ts: people's pictures.
  it("names none: no font service, no script, no picture from elsewhere", () => {
    const app = sources.filter(({ file }) => !file.startsWith(SAMPLE));
    // The exceptions are links a person opens in a new tab, with no referrer; nothing is loaded
    // from them. Add a skill's "Places to look", to the public shelves of skills, and the credit
    // to SkillHub, to its homepage with the app's tags.
    const shelf = /^src\/screens\/skill-import\/pages\.tsx:\d+: .*https:\/\/(github\.com\/anthropics\/|skills\.sh)/;
    const credit = /^src\/components\/Credit\.tsx:\d+: .*"https:\/\/skill-hub\.xyz\/\?utm_source=autopilot&utm_medium=app";$/;
    expect(found(/https?:\/\/[\w-]/, app).filter((line) => !shelf.test(line) && !credit.test(line))).toEqual([]);
    expect(found(/@import|url\(/, styles)).toEqual([]);
  });

  it("loads one script, the app's own, and gets its two fonts from packages", () => {
    const scripts = [...page.text.matchAll(/<script\b[^>]*>/g)].map((match) => match[0]);
    expect(scripts).toEqual(['<script type="module" src="/src/main.tsx">']);
    expect(page.text).not.toMatch(/<link\b[^>]*rel="(?:stylesheet|preconnect|preload)"/);
    const main = textOf("src/main.tsx");
    expect(main).toContain('import "@fontsource-variable/inter/index.css";');
    expect(main).toContain('import "@fontsource-variable/work-sans/index.css";');
    expect(main.split("@fontsource").length - 1).toBe(2);
  });

  it("shows SkillHub's own icon, from a file of its own", () => {
    const icons = [...page.text.matchAll(/<link\b[^>]*rel="[^"]*icon[^"]*"[^>]*>/g)];
    expect(icons.map((match) => match[0])).toEqual(['<link rel="icon" href="/favicon.ico" />']);
    const icon = readFileSync(path.join(web, "public/favicon.ico"));
    // An icon file begins with these four bytes, and then says how many pictures it holds.
    expect([...icon.subarray(0, 4)]).toEqual([0, 0, 1, 0]);
    expect(icon.readUInt16LE(4)).toBeGreaterThan(0);
    // Beside it, the service worker that shows pushed alerts.
    expect(readdirSync(path.join(web, "public")).sort()).toEqual(["alerts-sw.js", "favicon.ico"]);
    expect(page.text).not.toContain("data:");
  });
});

describe("the service worker", () => {
  it("only shows what is pushed, and opens Autopilot's own pages: it fetches nothing and keeps nothing", () => {
    const worker = readFileSync(path.join(web, "public/alerts-sw.js"), "utf8");
    expect(worker).not.toMatch(/\bfetch\b|importScripts|caches|indexedDB|localStorage|XMLHttpRequest|WebSocket|\beval\(|new Function/);
    expect([...worker.matchAll(/addEventListener\("(\w+)"/g)].map((match) => match[1])).toEqual([
      "install",
      "activate",
      "push",
      "notificationclick",
    ]);
  });
});

/** A bucket, as the addresses the API signs for a run's screenshots name it. */
const BUCKET = "https://autopilot-bucket.s3.us-east-1.amazonaws.com";

describe("the built page", () => {
  afterEach(() => vi.unstubAllEnvs());

  /** Every file the build makes, by name. What is in a picture is left out. */
  async function builtFiles(apiBase: string, screenshots = BUCKET): Promise<Source[]> {
    vi.stubEnv("VITE_API_BASE", apiBase);
    vi.stubEnv("VITE_SCREENSHOTS_ORIGIN", screenshots);
    const built = await build({
      root: web,
      configFile: path.join(web, "vite.config.ts"),
      logLevel: "silent",
      build: { write: false },
    });
    const outputs = Array.isArray(built) ? built : [built];
    const files: Source[] = [];
    for (const result of outputs) {
      if (!("output" in result)) continue;
      for (const made of result.output) {
        const text =
          made.type === "chunk" ? made.code : typeof made.source === "string" ? made.source : "";
        files.push({ file: made.fileName, text });
      }
    }
    return files;
  }

  async function builtPage(apiBase: string): Promise<string> {
    const files = await builtFiles(apiBase);
    const html = files.find(({ file }) => file === "index.html");
    if (html === undefined) throw new Error("the build made no index.html");
    return html.text;
  }

  it("carries a policy: its own files and worker, the API, people's pictures, the run's screenshots, and nothing else", async () => {
    const html = await builtPage("https://api.example.com/");
    const policy =
      "default-src 'none'; script-src 'self'; " +
      // The service worker that shows pushed alerts, from the page's own files.
      "worker-src 'self'; style-src 'self'; font-src 'self'; " +
      // The screenshots come from Autopilot's own bucket, and from no other on S3.
      `img-src 'self' https://avatars.githubusercontent.com ${BUCKET}; ` +
      "connect-src https://api.example.com; base-uri 'none'; " +
      // The form that begins a sign-in goes to the API, and setup's to GitHub. No other form goes anywhere.
      "form-action https://api.example.com https://github.com";
    // The build writes each quote in it as a character reference, which a browser reads back.
    const written = /<meta http-equiv="Content-Security-Policy" content="([^"]*)">/.exec(html);
    expect(written?.[1]?.replaceAll("&#39;", "'")).toBe(policy);
    expect(policy).toBe(contentSecurityPolicy("https://api.example.com/", `${BUCKET}/`));
    // What the deploy looks for before it ships the page.
    expect(html).toContain(`https://avatars.githubusercontent.com ${BUCKET};`);
    // It comes before everything it governs.
    const at = html.indexOf("Content-Security-Policy");
    for (const governed of ["<script", "<link", "<style"]) {
      const first = html.indexOf(governed);
      if (first !== -1) expect(at).toBeLessThan(first);
    }
  });

  it("sets its own referrer policy to strict-origin, ahead of its script", async () => {
    const html = await builtPage("https://api.example.com");
    // The API takes the form that begins a sign-in only from this page, and knows the page by
    // the origin a browser sends with a form. Under "no-referrer" or "same-origin" a browser
    // sends none. What the page says here counts over what its host says in a header.
    const said = [...html.matchAll(/<meta name="referrer" content="([^"]*)"/g)].map(
      (line) => line[1],
    );
    expect(said).toEqual(["strict-origin"]);
    expect(html.indexOf('<meta name="referrer"')).toBeLessThan(html.indexOf("<script"));
  });

  it("has nothing inline for that policy to stop", async () => {
    const html = await builtPage("https://api.example.com");
    const scripts = [...html.matchAll(/<script\b[^>]*>([^<]*)<\/script>/g)];
    expect(scripts).toHaveLength(1);
    for (const [tag, inside] of scripts) {
      expect(tag).toMatch(/ src="\/assets\/[\w.-]+\.js"/);
      expect(inside).toBe("");
    }
    expect(html).not.toMatch(/<style\b/);
    expect(html).not.toMatch(/\sstyle=|\son[a-z]+=/);
    for (const [, href] of html.matchAll(/<link\b[^>]*rel="stylesheet"[^>]*href="([^"]*)"/g)) {
      expect(href).toMatch(/^\/assets\/[\w.-]+\.css$/);
    }
  });

  it("keeps every picture a file, which is where the policy lets a picture come from", async () => {
    const files = await builtFiles("https://api.example.com");
    // Written into a script or a stylesheet, a picture is a "data:" address. The policy
    // shows pictures from the page's own files, and would leave such a one out.
    for (const { file, text } of files) expect(text, file).not.toMatch(/data:(?:image|font)\//);
    // The mark and the icons are drawn inline, so the build has no picture files of its own.
    const pictures = files.map(({ file }) => file).filter((file) => PICTURE.test(file));
    expect(pictures).toEqual([]);
  });

  it("lets the page call its own host when the API has no address of its own", () => {
    expect(contentSecurityPolicy("")).toContain("connect-src 'self';");
    expect(contentSecurityPolicy("")).toMatch(/; form-action 'self' https:\/\/github\.com$/);
    expect(contentSecurityPolicy("http://127.0.0.1:8787")).toContain(
      "connect-src http://127.0.0.1:8787;",
    );
    expect(contentSecurityPolicy("http://127.0.0.1:8787")).toMatch(
      /; form-action http:\/\/127\.0\.0\.1:8787 https:\/\/github\.com$/,
    );
  });

  it("shows no screenshots when the bucket is not named, and refuses one that is not an https origin", () => {
    expect(contentSecurityPolicy("")).toContain("img-src 'self' https://avatars.githubusercontent.com;");
    const refused = [
      "http://autopilot-bucket.s3.us-east-1.amazonaws.com",
      "https://autopilot-bucket.s3.us-east-1.amazonaws.com/transcripts",
      "https://autopilot-bucket.s3.us-east-1.amazonaws.com; script-src *",
      "https://*.s3.amazonaws.com",
      "https:",
      "*",
    ];
    for (const origin of refused) {
      expect(() => contentSecurityPolicy("", origin), origin).toThrow(/VITE_SCREENSHOTS_ORIGIN has to be https/);
    }
  });

  it("refuses an API address that is more than a scheme and a host", () => {
    const refused = [
      "https://api.example.com/path",
      "https://api.example.com; script-src *",
      "https://api.example.com 'unsafe-inline'",
      "javascript:alert(1)",
      "api.example.com",
      "https://",
      "*",
    ];
    for (const address of refused) {
      expect(() => contentSecurityPolicy(address), address).toThrow(/a scheme and a host/);
    }
  });
});

describe("motion", () => {
  it("runs an animation only for people who have not asked for less motion", () => {
    const moving = /\banimation(?:-name)?\s*:(?!\s*none\b)/;
    const outside = styles.map(({ file, text }) => ({
      file,
      text: withoutBlocks(text, "@media (prefers-reduced-motion: no-preference)"),
    }));
    expect(found(moving, outside)).toEqual([]);
    // And the pulse is there, inside such a block.
    const pill = textOf("src/components/status-pill.css");
    expect(pill).toMatch(/\[data-pulse\]/);
    expect(withoutBlocks(pill, "@media (prefers-reduced-motion: no-preference)")).not.toMatch(
      /\[data-pulse\]/,
    );
  });

  it("stops every animation and transition for people who have", () => {
    const base = textOf("src/styles/base.css");
    const start = base.indexOf("@media (prefers-reduced-motion: reduce)");
    expect(start).toBeGreaterThan(-1);
    const block = base.slice(start, base.indexOf("}", start));
    expect(block).toMatch(/\*,\s*\*::before,\s*\*::after \{/);
    expect(block).toContain("animation: none !important;");
    expect(block).toContain("transition: none !important;");
  });
});
