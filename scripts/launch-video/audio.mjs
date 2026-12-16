// The sound: soft music made by ffmpeg itself (nothing is downloaded), and the voice over it
// when there is one. The music drops while the voice speaks.
import { spawnSync } from "node:child_process";

function run(command, args) {
  const result = spawnSync(command, args, { encoding: "utf8", maxBuffer: 1 << 28 });
  if (result.error) throw new Error(`${command} did not start: ${result.error.message}. Is it installed?`);
  if (result.status !== 0) throw new Error(`${command} … failed:\n${(result.stderr ?? "").slice(-3000)}`);
  return result;
}

// Four slow chords, low and open: C, A minor, F, G. Each note is a plain tone with a little of
// its octave; the right ear hears it a hair sharper than the left, which is what makes it wide.
const CHORDS = [
  [130.81, 196.0, 293.66, 329.63, 493.88],
  [110.0, 164.81, 261.63, 329.63, 392.0],
  [87.31, 130.81, 220.0, 261.63, 329.63],
  [98.0, 146.83, 220.0, 293.66, 392.0],
];
const CHORD_SECONDS = 6;
const OVERLAP = 2.5;

/** Writes `seconds` of music to `file` (48 kHz stereo WAV). */
export function makeMusic({ ffmpeg, seconds, file }) {
  const count = Math.ceil(seconds / CHORD_SECONDS) + 1;
  const tone = (hz, level) => `${level}*sin(2*PI*${hz}*t)+${(level * 0.22).toFixed(4)}*sin(2*PI*${(hz * 2).toFixed(2)}*t)`;
  const side = (chord, detune) =>
    chord
      // The higher a note, the quieter: the top ones are only a shimmer.
      .map((hz, i) => tone((hz * detune).toFixed(3), [0.085, 0.07, 0.05, 0.04, 0.022][i]))
      .join("+");
  const graph = [];
  for (let n = 0; n < count; n++) {
    const chord = CHORDS[n % CHORDS.length];
    const length = CHORD_SECONDS + OVERLAP;
    graph.push(
      `aevalsrc=exprs='${side(chord, 1)}|${side(chord, 1.0018)}':d=${length}:s=48000,` +
        `afade=t=in:d=${OVERLAP}:curve=hsin,afade=t=out:st=${CHORD_SECONDS}:d=${OVERLAP}:curve=hsin,` +
        `adelay=${n * CHORD_SECONDS * 1000}:all=1[c${n}]`,
    );
  }
  graph.push(
    `${Array.from({ length: count }, (_, n) => `[c${n}]`).join("")}amix=inputs=${count}:normalize=0,` +
      // A slow swell, a soft top, and a room around it.
      `tremolo=f=0.11:d=0.25,lowpass=f=1900,aecho=0.8:0.6:110|230:0.22|0.14,` +
      `atrim=duration=${seconds.toFixed(3)},afade=t=in:d=1.5,afade=t=out:st=${Math.max(0, seconds - 2.5).toFixed(3)}:d=2.5[out]`,
  );
  run(ffmpeg, ["-y", "-loglevel", "error", "-filter_complex", graph.join(";"), "-map", "[out]", "-ar", "48000", "-ac", "2", "-c:a", "pcm_s16le", file]);
}

/** A voice segment as it came, made ready to mix: mono, 48 kHz, the silence at both ends cut. Returns its seconds. */
export function readyVoice({ ffmpeg, ffprobe, from, to }) {
  const quiet = "silenceremove=start_periods=1:start_threshold=-50dB:start_silence=0.05";
  run(ffmpeg, ["-y", "-loglevel", "error", "-i", from, "-af", `${quiet},areverse,${quiet},areverse`, "-ar", "48000", "-ac", "1", "-c:a", "pcm_s16le", to]);
  return Number(run(ffprobe, ["-v", "error", "-show_entries", "format=duration", "-of", "csv=p=0", to]).stdout.trim());
}

/**
 * The whole soundtrack: the music, and each voice segment where its scene starts.
 * `voices` is [{ file, at }] in seconds; with none, the music plays alone, a little louder.
 */
export function mixSound({ ffmpeg, music, voices, seconds, file }) {
  const inputs = ["-i", music, ...voices.flatMap((one) => ["-i", one.file])];
  const graph = [];
  if (voices.length === 0) {
    graph.push(`[0:a]volume=0.9,alimiter=limit=0.89[out]`);
  } else {
    voices.forEach((one, i) => graph.push(`[${i + 1}:a]adelay=${Math.round(one.at * 1000)}:all=1[v${i}]`));
    graph.push(
      `${voices.map((_, i) => `[v${i}]`).join("")}amix=inputs=${voices.length}:normalize=0,` +
        // The voice: its rumble off, evened out, and brought to one loudness.
        `highpass=f=70,acompressor=threshold=0.1:ratio=2.5:attack=15:release=180,loudnorm=I=-17:TP=-2:LRA=9,aresample=48000,` +
        `apad=whole_dur=${seconds.toFixed(3)},aformat=channel_layouts=stereo,asplit[voice][key]`,
      // The music under it, pushed down while the voice speaks and let back up in the gaps.
      `[0:a]volume=0.6[bed]`,
      `[bed][key]sidechaincompress=threshold=0.02:ratio=6:attack=180:release=900[ducked]`,
      `[ducked][voice]amix=inputs=2:normalize=0,alimiter=limit=0.89[out]`,
    );
  }
  run(ffmpeg, ["-y", "-loglevel", "error", ...inputs, "-filter_complex", graph.join(";"), "-map", "[out]", "-t", seconds.toFixed(3), "-ar", "48000", "-ac", "2", "-c:a", "pcm_s16le", file]);
}
