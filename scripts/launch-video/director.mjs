// What a scene can do: open a page, point, press, type, look closer, say something, and cut.
// Every move is made in a real browser on the real app; the recorder keeps what the screen showed.
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { sleep } from "./cdp.mjs";

export function director({ browser, origin, sceneDir, record = true, pace = 1 }) {
  const { send, evaluate, on } = browser;
  const stage = (name, ...args) => evaluate(`stage.${name}(...${JSON.stringify(args)})`);
  const wait = (ms) => sleep(ms * pace);

  // The recorder: one folder of pictures per clip, and when each was shown.
  let clip = null;
  let count = 0;
  // How much of the scene is on film so far, in seconds: its clips, less where they overlap.
  let filmed = 0;
  on("Page.screencastFrame", (frame) => {
    send("Page.screencastFrameAck", { sessionId: frame.sessionId }).catch(() => {});
    if (!clip) return;
    const file = `f${String(clip.frames.length).padStart(5, "0")}.png`;
    writeFileSync(path.join(clip.dir, file), Buffer.from(frame.data, "base64"));
    clip.frames.push({ file, at: frame.metadata.timestamp });
  });
  async function endClip() {
    if (!clip) return;
    const done = clip;
    // One more picture is asked for, so the last one's time on screen is known.
    await send("Page.stopScreencast");
    clip = null;
    const end = Date.now() / 1000;
    filmed += end - done.frames[0].at - (done.first ? 0 : done.join);
    writeFileSync(path.join(done.dir, "clip.json"), JSON.stringify({ name: done.name, join: done.join, frames: done.frames, end }));
  }
  /** Stays on the picture until the scene is this many seconds long: time for its words to be said. */
  async function hold(seconds) {
    if (!clip) return;
    const sofar = filmed + Date.now() / 1000 - clip.frames[0].at - (clip.first ? 0 : clip.join);
    if (sofar < seconds) await sleep((seconds - sofar) * 1000);
  }
  /**
   * Starts a clip. Clips are joined in order: `join` is how this one follows the one before,
   * in seconds of crossfade (0 is a straight cut).
   */
  async function startClip(name, { join = 0.4 } = {}) {
    await endClip();
    if (!record) return;
    const dir = path.join(sceneDir, `${String(count++).padStart(2, "0")}-${name}`);
    rmSync(dir, { recursive: true, force: true });
    mkdirSync(dir, { recursive: true });
    // The screen as it stands is the clip's first picture: the screencast sends one only when something moves.
    const { data } = await send("Page.captureScreenshot", { format: "png" });
    writeFileSync(path.join(dir, "f00000.png"), Buffer.from(data, "base64"));
    clip = { name, dir, join, first: count === 1, frames: [{ file: "f00000.png", at: Date.now() / 1000 }] };
    await send("Page.startScreencast", { format: "png", everyNthFrame: 2 });
  }

  const mouse = (type, { x, y }, more = {}) => send("Input.dispatchMouseEvent", { type, x, y, button: "none", ...more });
  async function hover(spec, options = {}) {
    // The camera follows the pointer to whatever it is about to touch.
    if (typeof spec === "string") await stage("reveal", spec, {});
    const at = await stage("cursorTo", spec, options);
    await mouse("mouseMoved", at);
    return at;
  }
  async function click(spec, options = {}) {
    const at = await hover(spec, options);
    await wait(options.before ?? 180);
    await stage("press");
    await mouse("mousePressed", at, { button: "left", clickCount: 1 });
    await sleep(70);
    await mouse("mouseReleased", at, { button: "left", clickCount: 1 });
    await wait(options.after ?? 350);
  }
  /** Types as a person does: a letter at a time, a little unevenly. */
  async function type(text, { each = 34 } = {}) {
    for (const letter of text) {
      await send("Input.insertText", { text: letter });
      await sleep(each * (0.6 + Math.random() * 0.8) * (letter === " " ? 1.5 : 1));
    }
  }
  /** Chooses from one of the app's lists: the pointer goes to it and presses, and its value changes. */
  async function pick(spec, label) {
    await hover(spec);
    await wait(160);
    await stage("press");
    await wait(260);
    await stage("pick", spec, label);
    await wait(450);
  }
  /** The pointer presses, and the film stops there: what the press would open is another scene's. */
  async function pressOnly(spec, options = {}) {
    await hover(spec, options);
    await wait(180);
    await stage("press");
    await wait(320);
  }
  const key = async (name, code = name, number = 0) => {
    await send("Input.dispatchKeyEvent", { type: "keyDown", key: name, code, windowsVirtualKeyCode: number });
    await send("Input.dispatchKeyEvent", { type: "keyUp", key: name, code, windowsVirtualKeyCode: number });
  };
  async function still(file) {
    const { data } = await send("Page.captureScreenshot", { format: "png" });
    writeFileSync(file, Buffer.from(data, "base64"));
  }

  return {
    origin,
    wait,
    sleep,
    stage,
    evaluate,
    clip: startClip,
    end: endClip,
    hold,
    hover,
    click,
    type,
    pick,
    pressOnly,
    key,
    still,
    open: (address) => stage("open", address),
    go: (address) => stage("go", address),
    zoom: (spec, options) => stage("zoom", spec, options ?? {}),
    size: (width) => stage("size", width),
    main: (options) => stage("main", options ?? {}),
    ring: (spec, options) => stage("ring", spec, options ?? {}),
    scroll: (spec, options) => stage("scroll", spec, options ?? {}),
    caption: (title, sub) => stage("caption", title, sub),
    card: (what) => stage("card", what),
    cardOff: () => stage("cardOff"),
    waitFor: (spec, ms) => stage("waitFor", spec, ms ?? 15000),
    waitGone: (spec, ms) => stage("waitGone", spec, ms ?? 15000),
    has: (spec) => stage("has", spec),
    text: () => stage("text"),
  };
}
