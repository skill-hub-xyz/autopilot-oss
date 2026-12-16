// What a re-render may want to change. The address is the one value the closing card and the
// poster print; `--address=` on the command line wins over it.
export const ADDRESS = "github.com/skill-hub-xyz/autopilot-oss";

/** The finished video. */
export const VIDEO = { width: 1920, height: 1080, fps: 30, crf: 21, maxSeconds: 120 };

/** The looping preview: parts of the finished video, each by its scene and clip and how far into the clip it starts. */
export const PREVIEW = {
  width: 960,
  fps: 15,
  colours: 192,
  parts: [
    { scene: "hook", clip: "card", from: 0.7, seconds: 2.3 },
    { scene: "run", clip: "plan", from: 1.7, seconds: 2.5 },
    { scene: "merge", clip: "press", from: 1.3, seconds: 2.6 },
    { scene: "security", clip: "fixed", from: 0.8, seconds: 2.4 },
  ],
};

/** Who made it, for the closing card's last line. The card shows the homepage without "https://". */
export const CREDIT = { by: "Developed by SkillHub", homepage: "https://skill-hub.xyz/" };
