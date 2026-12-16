import { importSentences, missedText, skillLineText, type SkillLine as Line } from "@autopilot/core/screens";
import type { RunEvent } from "../../api/types";

/** The run's line on its skill: the last `run` event that carries one. Null until the run has said. */
export function skillLineOf(events: readonly RunEvent[]): Line | null {
  for (let index = events.length - 1; index >= 0; index--) {
    const line = events[index]?.skillLine;
    if (line !== undefined) return line;
  }
  return null;
}

/**
 * One line under the run page's title: which skill the run uses, and who writes and reviews
 * (skillLineText, docs/design/README.md, "What a person sees"). A skill picked for the ticket and
 * not used is said first, and why. Nothing from a run from before skills were Autopilot's.
 */
export function SkillLine({ events }: { events: readonly RunEvent[] }) {
  const line = skillLineOf(events);
  if (line === null) return null;
  const text = skillLineText(line);
  // The pick that was not used is its own sentence, first: it reads as the news it is.
  const cut = line.missed ? missedText(line.missed).length : 0;
  // Imported skills: each left out, and why, said first as a missed pick is; each one Claude Code
  // used, by its source and commit, once a skill event names it.
  const used = events.flatMap((event) => (event.skill !== undefined ? [event.skill] : []));
  const imports = importSentences(line, used);
  const leftOut = imports.filter((sentence) => sentence.includes(" left out: "));
  const usedImports = imports.filter((sentence) => !sentence.includes(" left out: "));
  return (
    <p className="run-skill-line">
      {cut > 0 && <span className="run-skill-line__missed">{text.slice(0, cut)}</span>}
      {leftOut.map((sentence, index) => (
        <span key={sentence} className="run-skill-line__missed">
          {cut > 0 || index > 0 ? ` ${sentence}` : sentence}
        </span>
      ))}
      {cut === 0 && leftOut.length > 0 ? " " : ""}
      {cut > 0 ? text.slice(cut) : text}
      {usedImports.map((sentence) => ` ${sentence}`).join("")}
    </p>
  );
}
