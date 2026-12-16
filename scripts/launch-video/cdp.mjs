// A small driver for Chrome for Testing (the browser Playwright keeps on this machine) over its
// debugging port. No package is needed: Node's own WebSocket and fetch do the talking.
import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import path from "node:path";

export const sleep = (ms) => new Promise((done) => setTimeout(done, ms));

/** The newest Chrome for Testing in Playwright's cache, or the one CHROME names. */
export function findChrome() {
  if (process.env.CHROME) return process.env.CHROME;
  const cache = path.join(process.env.HOME ?? "", "Library/Caches/ms-playwright");
  const builds = existsSync(cache)
    ? readdirSync(cache)
        .filter((one) => /^chromium-\d+$/.test(one))
        .sort((a, b) => Number(b.split("-")[1]) - Number(a.split("-")[1]))
    : [];
  for (const build of builds) {
    for (const arch of ["chrome-mac-arm64", "chrome-mac-x64", "chrome-mac"]) {
      const file = path.join(cache, build, arch, "Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing");
      if (existsSync(file)) return file;
    }
    const linux = path.join(cache, build, "chrome-linux/chrome");
    if (existsSync(linux)) return linux;
  }
  throw new Error("No Chrome for Testing found. Run `npx playwright install chromium`, or set CHROME to a Chrome binary.");
}

/** Starts a headless Chrome with one page of the given size and returns the means to drive it. */
export async function openBrowser({ width, height, scratch, scale = 1 }) {
  const profile = mkdtempSync(path.join(scratch, "profile-"));
  const port = 9300 + Math.floor(Math.random() * 300);
  const chrome = spawn(
    findChrome(),
    [
      "--headless=new",
      `--remote-debugging-port=${port}`,
      `--user-data-dir=${profile}`,
      `--window-size=${width},${height}`,
      "--no-first-run",
      "--hide-scrollbars",
      "--force-color-profile=srgb",
      "--disable-background-timer-throttling",
      "--disable-renderer-backgrounding",
      "--disable-backgrounding-occluded-windows",
      "about:blank",
    ],
    { stdio: "ignore" },
  );
  let targets = [];
  for (let i = 0; i < 100; i++) {
    try {
      targets = await (await fetch(`http://127.0.0.1:${port}/json`)).json();
      if (targets.some((one) => one.type === "page")) break;
    } catch {}
    await sleep(100);
  }
  const target = targets.find((one) => one.type === "page");
  if (!target) throw new Error("Chrome did not start");
  const ws = new WebSocket(target.webSocketDebuggerUrl);
  await new Promise((done) => ws.addEventListener("open", done, { once: true }));
  let id = 0;
  const waiting = new Map();
  const listeners = new Map();
  const problems = [];
  ws.addEventListener("message", (message) => {
    const data = JSON.parse(message.data);
    if (data.id && waiting.has(data.id)) {
      const one = waiting.get(data.id);
      waiting.delete(data.id);
      data.error ? one.reject(new Error(`${one.method}: ${JSON.stringify(data.error)}`)) : one.resolve(data.result);
      return;
    }
    const p = data.params ?? {};
    if (data.method === "Runtime.exceptionThrown")
      problems.push(`uncaught: ${(p.exceptionDetails?.exception?.description ?? p.exceptionDetails?.text ?? "").slice(0, 300)}`);
    if (data.method === "Runtime.consoleAPICalled" && p.type === "error")
      problems.push(`console: ${(p.args ?? []).map((one) => one.value ?? one.description ?? "").join(" ").slice(0, 300)}`);
    for (const listener of listeners.get(data.method) ?? []) listener(p);
  });
  const send = (method, params = {}) =>
    new Promise((resolve, reject) => {
      const n = ++id;
      waiting.set(n, { resolve, reject, method });
      ws.send(JSON.stringify({ id: n, method, params }));
    });
  const on = (method, listener) => listeners.set(method, [...(listeners.get(method) ?? []), listener]);
  const evaluate = async (expression) => {
    const answer = await send("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true });
    if (answer.exceptionDetails) throw new Error(`in the page: ${answer.exceptionDetails.exception?.description ?? answer.exceptionDetails.text}\n${expression.slice(0, 300)}`);
    return answer.result?.value;
  };
  await send("Page.enable");
  await send("Runtime.enable");
  await send("Emulation.setDeviceMetricsOverride", { width, height, deviceScaleFactor: scale, mobile: false });
  const close = async () => {
    try {
      ws.close();
    } catch {}
    chrome.kill();
    await sleep(300);
    rmSync(profile, { recursive: true, force: true });
  };
  return { send, on, evaluate, close, problems };
}
