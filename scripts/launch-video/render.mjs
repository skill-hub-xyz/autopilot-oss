#!/usr/bin/env node
// Makes Autopilot's launch video from the real web app on its sample data.
//
//   node scripts/launch-video/render.mjs                         the whole video
//   node scripts/launch-video/render.mjs --address=github.com/acme/autopilot
//   node scripts/launch-video/render.mjs --only=close,security   film these scenes again, keep the rest
//
// It builds the web app with VITE_SAMPLE_DATA=1, films each scene of scenes.mjs in a headless
// Chrome for Testing, and has ffmpeg join the clips into docs/media/launch.mp4, a looping
// launch.gif and launch-poster.png. See README.md beside this file.
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { makeMusic, mixSound, readyVoice } from "./audio.mjs";
import { openBrowser, sleep } from "./cdp.mjs";
import { ADDRESS, PREVIEW, VIDEO } from "./config.mjs";
import { director } from "./director.mjs";
import { NARRATION, TIMING, estimate } from "./narration.mjs";
import { poster, scenes } from "./scenes.mjs";
import { serve } from "./serve.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, "../..");
const flags = Object.fromEntries(
  process.argv.slice(2).map((one) => {
    const [name, ...value] = one.replace(/^--/, "").split("=");
    return [name, value.length ? value.join("=") : "true"];
  }),
);
const address = flags.address ?? process.env.LAUNCH_ADDRESS ?? ADDRESS;
const work = path.resolve(flags.work ?? path.join(root, "node_modules/.cache/launch-video"));
const out = path.resolve(flags.out ?? path.join(root, "docs/media"));
const voiceDir = path.resolve(flags.voice ?? path.join(here, ".voice"));
const only = flags.only ? flags.only.split(",") : null;
const ffmpeg = process.env.FFMPEG ?? "ffmpeg";
const ffprobe = process.env.FFPROBE ?? "ffprobe";
mkdirSync(work, { recursive: true });
mkdirSync(out, { recursive: true });

function run(command, args, options = {}) {
  const result = spawnSync(command, args, { encoding: "utf8", maxBuffer: 1 << 28, ...options });
  if (result.error) throw new Error(`${command} did not start: ${result.error.message}. Is it installed?`);
  if (result.status !== 0) throw new Error(`${command} ${args.slice(0, 6).join(" ")} … failed:\n${(result.stderr ?? "").slice(-3000)}`);
  return result.stdout;
}
const say = (words) => console.log(`[launch-video] ${words}`);
/** Waits for the stage page to be there, however long the browser takes to open it. */
async function stageReady(browser) {
  for (let tries = 0; tries < 100; tries++) {
    if (await browser.evaluate("typeof stage === 'object'").catch(() => false)) break;
    await sleep(200);
  }
  await sleep(400);
  await browser.evaluate("stage.ready()");
}

// 1. The app, built on its sample data.
const site = path.join(work, "site");
if (flags["keep-build"] !== "true" || !existsSync(path.join(site, "index.html"))) {
  say("building the web app on its sample data");
  run("pnpm", ["exec", "vite", "build", "--outDir", site, "--emptyOutDir"], {
    cwd: path.join(root, "apps/web"),
    env: { ...process.env, VITE_SAMPLE_DATA: "1", VITE_API_BASE: "" },
  });
}
const web = createRequire(path.join(root, "apps/web/package.json"));
const fonts = {
  "work-sans.woff2": web.resolve("@fontsource-variable/work-sans/files/work-sans-latin-wght-normal.woff2"),
  "inter.woff2": web.resolve("@fontsource-variable/inter/files/inter-latin-wght-normal.woff2"),
};

// 2. The voice, when voice.mjs has made it: how long each scene's words take. A scene whose
// words were changed since, or never spoken, is timed by a guess and plays without them.
const said = existsSync(path.join(voiceDir, "voice.json")) ? JSON.parse(readFileSync(path.join(voiceDir, "voice.json"), "utf8")) : {};
const voiceWork = path.join(work, "voice");
mkdirSync(voiceWork, { recursive: true });
const spoken = {};
for (const [name, text] of Object.entries(NARRATION)) {
  if (!scenes.some((scene) => scene.name === name)) throw new Error(`narration.mjs has words for ${name}, and there is no such scene`);
  const from = path.join(voiceDir, `${name}.wav`);
  if (existsSync(from) && said[name]?.text === text) {
    const file = path.join(voiceWork, `${name}.wav`);
    spoken[name] = { file, seconds: readyVoice({ ffmpeg, ffprobe, from, to: file }) };
  } else {
    if (existsSync(from)) say(`the words for ${name} changed since its voice was made: run voice.mjs --only=${name}`);
    spoken[name] = { file: null, seconds: estimate(text) };
  }
}
const voiced = Object.values(spoken).filter((one) => one.file).length;
say(voiced === 0 ? `no voice track in ${voiceDir}: music only, timed by a guess at the voice` : `voice for ${voiced} of ${Object.keys(NARRATION).length} scenes`);
/** How long a scene must stay on screen for its words. */
const need = (name) => (spoken[name] ? Number((TIMING.lead + spoken[name].seconds + TIMING.tail).toFixed(2)) : 0);

// 3. Film the scenes that are asked for, any that were never filmed, and any whose words no
// longer take the time they were filmed for.
const clipsDir = path.join(work, "clips");
const filmedFor = (name) => {
  try {
    return JSON.parse(readFileSync(path.join(clipsDir, name, "done"), "utf8")).need;
  } catch {
    return null;
  }
};
const wanted = scenes.filter((scene) => {
  const was = filmedFor(scene.name);
  return (only ? only.includes(scene.name) : flags.assemble !== "true") || was === null || Math.abs(was - need(scene.name)) > 0.1;
});
if (only) for (const name of only) if (name !== "poster" && !scenes.some((scene) => scene.name === name)) throw new Error(`no scene is called ${name}: ${scenes.map((scene) => scene.name).join(", ")}`);
const wantPoster = !only || only.includes("poster") || !existsSync(path.join(work, "poster.png"));
if (wanted.length > 0 || wantPoster) {
  const server = await serve({ site, fonts });
  for (const scene of wanted) {
    say(`filming ${scene.name}`);
    const sceneDir = path.join(clipsDir, scene.name);
    rmSync(sceneDir, { recursive: true, force: true });
    mkdirSync(sceneDir, { recursive: true });
    // A browser of its own for each scene: the sample starts from the same state every time.
    const browser = await openBrowser({ width: VIDEO.width, height: VIDEO.height, scratch: work });
    try {
      // The sample's session: it has the shape of a token and opens nothing (apps/web/src/sample/server.ts).
      await browser.send("Page.addScriptToEvaluateOnNewDocument", {
        source: 'try { localStorage.setItem("autopilot.session", "sample-data-not-a-real-token"); localStorage.setItem("autopilot.alerts-later", "1"); } catch {}',
      });
      await browser.send("Page.navigate", { url: `${server.origin}/__stage/stage.html` });
      await stageReady(browser);
      const d = director({ browser, origin: server.origin, sceneDir });
      await scene.run(d, { address });
      await d.hold(need(scene.name));
      await d.end();
      if (browser.problems.length) say(`  the page complained: ${[...new Set(browser.problems)].slice(0, 5).join(" | ")}`);
      writeFileSync(path.join(sceneDir, "done"), JSON.stringify({ need: need(scene.name) }));
    } finally {
      await browser.close();
    }
  }
  if (wantPoster) {
    say("taking the poster");
    const browser = await openBrowser({ width: VIDEO.width, height: VIDEO.height, scratch: work });
    try {
      await browser.send("Page.addScriptToEvaluateOnNewDocument", {
        source: 'try { localStorage.setItem("autopilot.session", "sample-data-not-a-real-token"); localStorage.setItem("autopilot.alerts-later", "1"); } catch {}',
      });
      await browser.send("Page.navigate", { url: `${server.origin}/__stage/stage.html` });
      await stageReady(browser);
      const d = director({ browser, origin: server.origin, sceneDir: work, record: false });
      await poster(d, { address });
      await d.still(path.join(work, "poster.png"));
    } finally {
      await browser.close();
    }
  }
  await server.stop();
}

// 4. Each clip becomes a short film at a steady 30 pictures a second.
const clips = [];
for (const scene of scenes) {
  const sceneDir = path.join(clipsDir, scene.name);
  for (const name of readdirSync(sceneDir).filter((one) => statSync(path.join(sceneDir, one)).isDirectory()).sort()) {
    const dir = path.join(sceneDir, name);
    const meta = JSON.parse(readFileSync(path.join(dir, "clip.json"), "utf8"));
    const film = path.join(dir, "clip.mp4");
    if (!existsSync(film)) {
      // One line for each thirtieth of a second: the picture that was on the screen then.
      const lines = ["ffconcat version 1.0"];
      const began = meta.frames[0].at;
      const total = Math.max(1, Math.round((Math.max(meta.end, meta.frames.at(-1).at) - began) * VIDEO.fps));
      for (let n = 0, i = 0; n < total; n++) {
        const at = began + n / VIDEO.fps;
        while (i + 1 < meta.frames.length && meta.frames[i + 1].at <= at + 0.001) i++;
        lines.push(`file ${meta.frames[i].file}`, `duration ${(1 / VIDEO.fps).toFixed(6)}`);
      }
      writeFileSync(path.join(dir, "list.txt"), lines.join("\n") + "\n");
      run(ffmpeg, [
        "-y", "-loglevel", "error", "-f", "concat", "-safe", "0", "-i", path.join(dir, "list.txt"),
        "-vf", `settb=1/${VIDEO.fps},setpts=N,fps=${VIDEO.fps},scale=${VIDEO.width}:${VIDEO.height}:flags=lanczos:out_color_matrix=bt709:out_range=tv,format=yuv420p`,
        "-c:v", "libx264", "-preset", "veryfast", "-crf", "10", "-colorspace", "bt709", "-color_primaries", "bt709", "-color_trc", "bt709", film,
      ]);
    }
    const seconds = Number(run(ffprobe, ["-v", "error", "-show_entries", "format=duration", "-of", "csv=p=0", film]).trim());
    clips.push({ scene: scene.name, name: meta.name, join: meta.join, film, seconds });
  }
}

// 5. The clips, joined: a crossfade where a clip asks for one, a straight cut where it does not.
const inputs = clips.flatMap((clip) => ["-i", clip.film]);
const graph = [];
let last = "0:v";
let length = clips[0].seconds;
clips[0].start = 0;
clips.slice(1).forEach((clip, i) => {
  const n = i + 1;
  const fade = Math.min(clip.join, clip.seconds / 2, clips[i].seconds / 2);
  const label = `v${n}`;
  if (fade > 0.01) {
    graph.push(`[${last}][${n}:v]xfade=transition=fade:duration=${fade.toFixed(3)}:offset=${(length - fade).toFixed(3)}[${label}]`);
    clip.start = length - fade;
    length += clip.seconds - fade;
  } else {
    graph.push(`[${last}][${n}:v]concat=n=2:v=1:a=0[${label}]`);
    clip.start = length;
    length += clip.seconds;
  }
  last = label;
});
graph.push(`[${last}]format=yuv420p[out]`);
const video = path.join(out, "launch.mp4");

// 6. The sound: music the whole way, and each scene's words from where the scene starts.
const music = path.join(work, "music.wav");
const sound = path.join(work, "sound.wav");
makeMusic({ ffmpeg, seconds: length, file: music });
const voices = scenes
  .filter((scene) => spoken[scene.name]?.file)
  .map((scene) => ({ scene: scene.name, file: spoken[scene.name].file, at: clips.find((clip) => clip.scene === scene.name).start + TIMING.lead, seconds: spoken[scene.name].seconds }));
voices.forEach((one, i) => {
  const next = voices[i + 1];
  if (next && one.at + one.seconds > next.at) say(`  the words of ${one.scene} run ${(one.at + one.seconds - next.at).toFixed(1)} s into ${next.scene}`);
});
mixSound({ ffmpeg, music, voices, seconds: length, file: sound });

say(`joining ${clips.length} clips, ${length.toFixed(1)} s, with ${voices.length ? "voice and music" : "music"}`);
run(ffmpeg, [
  "-y", "-loglevel", "error", ...inputs, "-i", sound, "-filter_complex", graph.join(";"), "-map", "[out]", "-map", `${clips.length}:a`,
  "-c:a", "aac", "-b:a", "160k", "-ar", "48000",
  "-r", String(VIDEO.fps), "-c:v", "libx264", "-preset", "slow", "-crf", String(flags.crf ?? VIDEO.crf), "-profile:v", "high", "-pix_fmt", "yuv420p",
  "-colorspace", "bt709", "-color_primaries", "bt709", "-color_trc", "bt709", "-movflags", "+faststart", "-t", length.toFixed(3), video,
]);

// 7. The looping preview and the poster.
const parts = PREVIEW.parts.map((part) => {
  const clip = clips.find((one) => one.scene === part.scene && (part.clip === undefined || one.name === part.clip));
  if (!clip) throw new Error(`the preview asks for ${part.scene}/${part.clip ?? "*"}, and there is no such clip`);
  return { from: clip.start + part.from, seconds: part.seconds };
});
const cut = parts.map((part, i) => `[0:v]trim=start=${part.from.toFixed(2)}:duration=${part.seconds},setpts=PTS-STARTPTS,fps=${PREVIEW.fps},scale=${PREVIEW.width}:-2:flags=lanczos[p${i}]`);
const joined = `${parts.map((_, i) => `[p${i}]`).join("")}concat=n=${parts.length}:v=1:a=0,split[a][b];[a]palettegen=max_colors=${PREVIEW.colours}:stats_mode=diff[pal];[b][pal]paletteuse=dither=bayer:bayer_scale=5:diff_mode=rectangle`;
run(ffmpeg, ["-y", "-loglevel", "error", "-i", video, "-filter_complex", [...cut, joined].join(";"), "-loop", "0", path.join(out, "launch.gif")]);
run(ffmpeg, ["-y", "-loglevel", "error", "-i", path.join(work, "poster.png"), "-vf", "scale=1280:720:flags=lanczos", "-frames:v", "1", "-update", "1", path.join(out, "launch-poster.png")]);

// 8. Stills to look through, one every two seconds, when asked.
if (flags.stills) {
  const dir = path.resolve(flags.stills);
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(dir, { recursive: true });
  run(ffmpeg, ["-y", "-loglevel", "error", "-i", video, "-vf", "fps=1/2", "-start_number", "0", path.join(dir, "still-%03d.png")]);
  for (const one of readdirSync(dir)) {
    const n = Number(/(\d+)/.exec(one)[1]);
    // fps=1/2 takes the middle of each two seconds: name each still by its time.
    const at = n * 2 + 1;
    const name = `at-${String(Math.floor(at / 60))}m${String(at % 60).padStart(2, "0")}s.png`;
    run("mv", [path.join(dir, one), path.join(dir, name)]);
  }
}

const mb = (file) => (statSync(file).size / 1e6).toFixed(1);
const seconds = Number(run(ffprobe, ["-v", "error", "-show_entries", "format=duration", "-of", "csv=p=0", video]).trim());
writeFileSync(path.join(work, "timeline.json"), JSON.stringify(clips.map(({ scene, name, start, seconds: s }) => ({ scene, name, start: Number(start.toFixed(2)), seconds: Number(s.toFixed(2)) })), null, 1));
say(`launch.mp4: ${Math.floor(seconds / 60)}:${String(Math.round(seconds % 60)).padStart(2, "0")}, ${mb(video)} MB · launch.gif: ${mb(path.join(out, "launch.gif"))} MB · the address on it: ${address}`);
for (const clip of clips) say(`  ${clip.start.toFixed(1).padStart(6)} s  ${clip.scene} / ${clip.name}  (${clip.seconds.toFixed(1)} s)`);
say(`sound: ${voices.length ? `voice for ${voices.length} scenes over music` : "music only (no voice track yet: node scripts/launch-video/voice.mjs)"}`);
if (seconds > VIDEO.maxSeconds) {
  console.error(`[launch-video] the video is longer than ${VIDEO.maxSeconds} s`);
  process.exit(1);
}
