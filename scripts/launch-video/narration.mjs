// What the voice says, scene by scene. A scene's words start as its picture does, and the scene
// stays on screen until they are said: change the words and the film re-times itself.
// `voice.mjs` turns these into speech; `render.mjs` mixes them over the music.

/** One entry for each scene of scenes.mjs that is spoken over, by the scene's name. */
export const NARRATION = {
  hook: "This is Autopilot. It takes a Linear ticket all the way to production.",
  send: "Start with a ticket from Linear, and send it to Autopilot. Pick the model and the skill, or let Autopilot choose. A label in Linear does the same.",
  run: "Claude Code works in a container of its own, and you watch every step. When something is unclear, it asks. Codex reviews the plan, and nothing is written until you approve it. Then come the code, the tests, and a pull request.",
  ticket: "One page holds the pull request, its checks, Codex's verdict, and the fix explained in plain words.",
  merge: "Merge from the same page. If there is a conflict, Claude fixes it, and the merge goes through by itself.",
  ship: "Merging deploys. Releases and Environments show what is live. No GitHub tab. No Linear tab.",
  task: "No ticket yet? Say what you want in plain words. Autopilot drafts the ticket, and starts the same way.",
  cost: "What did it cost? Usage shows each plan's limit and your pace, what each ticket cost, and every person's share.",
  insights: "Insights shows how long work takes, and who it was waiting on.",
  security: "Security runs four scanners, and matches every finding to its real CVE. One press makes the ticket, and Autopilot fixes it. It reads Fixed only when a later scan no longer sees it.",
  close: "Autopilot is open source, under the MIT licence. Developed by SkillHub.",
};

/**
 * The voice. The model and the voices are OpenAI's text-to-speech ones, as its guide lists
 * them (developers.openai.com/api/docs/guides/text-to-speech); `--voice=` on voice.mjs picks
 * another. OpenAI has said this model stops on 6 January 2027.
 */
export const VOICE = {
  model: "gpt-4o-mini-tts",
  voice: "marin",
  instructions:
    "A warm, calm, confident narrator for a short product video. Natural and unhurried, friendly but not excited. Even pace, clear consonants, a short pause at each full stop.",
  /** How fast the voice is taken to speak, until the real track says: words a second. */
  wordsPerSecond: 2.6,
};

/** Where in a scene its words start, and how long the scene stays after them (the next scene fades in over the last of it): seconds. */
export const TIMING = { lead: 0.4, tail: 0.9 };

export const words = (text) => text.trim().split(/\s+/).length;
/** How long a scene's words are taken to last when there is no voice track to measure. */
export const estimate = (text) => words(text) / VOICE.wordsPerSecond + 0.25 * (text.match(/[.?!]/g)?.length ?? 0);
