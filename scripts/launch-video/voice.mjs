#!/usr/bin/env node
// Makes the video's voice track from narration.mjs with OpenAI's text-to-speech.
//
//   node scripts/launch-video/voice.mjs                 every scene's words
//   node scripts/launch-video/voice.mjs --only=close    only these scenes again
//   node scripts/launch-video/voice.mjs --voice=cedar   another of OpenAI's voices
//   node scripts/launch-video/voice.mjs --dry           say what would be sent, and send nothing
//
// It asks for the OpenAI API key and shows nothing as it is typed or pasted. The key is taken
// no other way: not from a file, not from the command line, not from the environment. It is
// held in memory for the requests, sent only to api.openai.com, and never written or printed.
import { mkdirSync, readFileSync, renameSync, writeFileSync, existsSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { NARRATION, VOICE, words } from "./narration.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const flags = Object.fromEntries(
  process.argv.slice(2).map((one) => {
    const [name, ...value] = one.replace(/^--/, "").split("=");
    return [name, value.length ? value.join("=") : "true"];
  }),
);
for (const name of Object.keys(flags)) {
  if (!["only", "voice", "dry", "out"].includes(name)) {
    console.error(`voice.mjs does not know --${name}. The key is never given on the command line: it is asked for.`);
    process.exit(2);
  }
}
const out = path.resolve(flags.out ?? path.join(here, ".voice"));
const voice = flags.voice ?? VOICE.voice;
const only = flags.only ? flags.only.split(",") : null;
if (only) for (const name of only) if (!(name in NARRATION)) throw new Error(`no scene is called ${name}: ${Object.keys(NARRATION).join(", ")}`);
const wanted = Object.entries(NARRATION).filter(([scene]) => !only || only.includes(scene));
const total = wanted.reduce((sum, [, text]) => sum + words(text), 0);

console.log(`Voice: OpenAI ${VOICE.model}, "${voice}". ${wanted.length} scenes, ${total} words, to ${out}`);
if (flags.dry === "true") {
  for (const [scene, text] of wanted) console.log(`\n${scene} (${words(text)} words)\n  ${text}`);
  process.exit(0);
}

/** Asks for one line and echoes none of it. */
function askHidden(question) {
  const { stdin, stdout } = process;
  if (!stdin.isTTY || !stdout.isTTY) {
    console.error("Run this in your own terminal. It asks for the key there, and takes it no other way.");
    process.exit(2);
  }
  return new Promise((resolve) => {
    let typed = "";
    stdout.write(question);
    stdin.setRawMode(true);
    stdin.resume();
    stdin.setEncoding("utf8");
    const finish = (value) => {
      stdin.setRawMode(false);
      stdin.pause();
      stdin.removeListener("data", onData);
      stdout.write("\n");
      resolve(value);
    };
    const onData = (chunk) => {
      for (const letter of chunk) {
        if (letter === "\r" || letter === "\n") return finish(typed);
        if (letter === "\u0003" || letter === "\u0004") {
          // Ctrl-C or Ctrl-D: stop, and leave the terminal as it was.
          stdin.setRawMode(false);
          stdout.write("\nStopped. Nothing was sent.\n");
          process.exit(130);
        }
        if (letter === "\u007f" || letter === "\b") typed = typed.slice(0, -1);
        else if (letter >= " ") typed += letter;
      }
    };
    stdin.on("data", onData);
  });
}

/** An error's words with anything shaped like a key taken out. */
const scrub = (text) => String(text).replace(/sk-[\w*.-]{4,}/g, "sk-…").slice(0, 300);

let key = (await askHidden("OpenAI API key (hidden, press Enter): ")).trim();
if (key === "") {
  console.error("No key was given. Nothing was sent.");
  process.exit(2);
}

mkdirSync(out, { recursive: true });
const indexFile = path.join(out, "voice.json");
const index = existsSync(indexFile) ? JSON.parse(readFileSync(indexFile, "utf8")) : {};

try {
  for (const [scene, text] of wanted) {
    process.stdout.write(`  ${scene} … `);
    let response;
    try {
      response = await fetch("https://api.openai.com/v1/audio/speech", {
        method: "POST",
        headers: { authorization: `Bearer ${key}`, "content-type": "application/json" },
        body: JSON.stringify({ model: VOICE.model, voice, input: text, instructions: VOICE.instructions, response_format: "wav" }),
        signal: AbortSignal.timeout(120_000),
      });
    } catch (error) {
      throw new Error(`OpenAI could not be reached (${scrub(error?.cause?.code ?? error?.name ?? "network")}).`);
    }
    if (response.status === 401) throw new Error("OpenAI did not accept the key (401). Check it and run this again.");
    if (!response.ok) {
      let why = "";
      try {
        const body = await response.json();
        why = scrub(body?.error?.message ?? body?.error?.code ?? "");
      } catch {}
      throw new Error(`OpenAI answered ${response.status}${why ? `: ${why}` : ""}`);
    }
    const sound = Buffer.from(await response.arrayBuffer());
    const file = path.join(out, `${scene}.wav`);
    writeFileSync(`${file}.part`, sound);
    renameSync(`${file}.part`, file);
    // What was said, so the render knows when the words have changed since.
    index[scene] = { text, voice, model: VOICE.model };
    writeFileSync(indexFile, JSON.stringify(index, null, 1) + "\n");
    console.log(`done (${(sound.length / 1e6).toFixed(1)} MB)`);
  }
  console.log(`\nThe voice track is in ${out}. Now: node scripts/launch-video/render.mjs`);
} catch (error) {
  console.log("failed");
  console.error(scrub(error.message));
  process.exitCode = 1;
} finally {
  key = null;
}
