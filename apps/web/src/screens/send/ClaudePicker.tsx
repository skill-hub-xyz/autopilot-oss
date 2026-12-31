import { CLAUDE_EFFORTS, CLAUDE_EFFORT_NAMES, isClaudeEffort, isOfferedIn, type ClaudeChoice } from "@autopilot/core/screens";
import { ChevronDownIcon } from "../../components/icons";
import { PillSelect } from "../../components/PillSelect";
import { modelOptions, pickIn, useModels } from "../../lib/models";
import type { SkillGroups } from "./ticket";
import "../../components/pill-select.css";

const EFFORT_OPTIONS = CLAUDE_EFFORTS.map((effort) => ({ value: effort, label: CLAUDE_EFFORT_NAMES[effort] }));

/** The skill pill's first choice, and the default: Autopilot decides which skill the run uses. */
export const AUTOPILOT_DECIDES = "Skill: Autopilot decides";

/** The skill pill's groups, under their headings, in this order. */
export const SKILL_GROUPS = { library: "Autopilot", imported: "Imported", repo: "This repository" } as const;

/**
 * What the picked skill does, in one line under the pills: a library skill's summary, an imported
 * skill's source, commit and summary, a repository skill's description, or what "Autopilot
 * decides" comes to for this repository. With a default import, the line names the library
 * skill too: a run that cannot be given the import falls to it.
 */
export function skillAbout(skill: string | undefined, groups: SkillGroups): string | null {
  if (skill === undefined) {
    const fallback = groups.defaultSkill !== null && groups.library.some((known) => known.name === groups.defaultSkill) ? groups.defaultSkill : null;
    const imported = groups.defaultImport !== null && groups.imported.some((known) => known.name === groups.defaultImport) ? groups.defaultImport : null;
    const orElse = imported === null ? "" : fallback ? `, or ${fallback} when it cannot be given` : "";
    if (groups.repo.length > 0) {
      if (imported !== null) return `Autopilot decides: Claude uses this repository's skill that fits, or else the imported skill ${imported}${orElse}.`;
      return fallback
        ? `Autopilot decides: Claude uses this repository's skill that fits, or else ${fallback}.`
        : "Autopilot decides: Claude uses this repository's skill that fits.";
    }
    if (imported !== null) return `Autopilot decides: this repository has no skills of its own, so the run uses the imported skill ${imported}${orElse}.`;
    return fallback ? `Autopilot decides: this repository has no skills of its own, so the run uses ${fallback}.` : null;
  }
  const library = groups.library.find((known) => known.name === skill);
  if (library) return `${library.name}: ${library.summary}`;
  const imported = groups.imported.find((known) => known.name === skill);
  if (imported) return `${imported.name}, imported from ${imported.source} at ${imported.commit.slice(0, 7)}: ${imported.summary}`;
  const own = groups.repo.find((known) => known.name === skill);
  return own ? `${own.name}: ${own.description}` : null;
}

/**
 * The model, the effort and the skill the ticket's runs use, beside Start run on the Send
 * sheet. Model offers the frame's models: those that come with Autopilot and those an admin
 * added in Settings, Models. Model and Effort start from the repository's author binding
 * (Settings → Skills), or the frame's default. A value that names an earlier model shows as the
 * model that took its place, and one no longer offered as the default, at the effort it had. The skill pill offers "Autopilot decides" first, then its
 * groups: Autopilot's library skills switched on for the repository, the imported skills on for
 * it (only when there is one), and the repository's own.
 * It shows whenever either group has a skill. The pick goes with Start run, and every run of the
 * ticket uses it: its plan, each part, and any try again.
 */
export function ClaudePicker({
  value: given,
  onChange,
  skills,
  disabled = false,
}: {
  value: ClaudeChoice;
  onChange(next: ClaudeChoice): void;
  /** The skills on offer. Null while they are not known, or for a ticket with no one repository. */
  skills: SkillGroups | null;
  disabled?: boolean;
}) {
  const models = useModels();
  // A starting value given with a model no longer offered (a page open since before) shows as the frame says.
  const value = pickIn(models, given);
  const library = skills?.library ?? [];
  const own = skills?.repo ?? [];
  const imported = skills?.imported ?? [];
  const offered = [...library, ...imported, ...own].map((skill) => skill.name);
  return (
    <span className="claude-picker">
      <PillSelect
        label="Model"
        value={value.model}
        options={modelOptions(models)}
        disabled={disabled}
        onChange={(model) => {
          if (isOfferedIn(models, model)) onChange({ ...value, model });
        }}
      />
      <PillSelect
        label="Effort"
        value={value.effort}
        options={EFFORT_OPTIONS}
        disabled={disabled}
        onChange={(effort) => {
          if (isClaudeEffort(effort)) onChange({ ...value, effort });
        }}
      />
      {offered.length > 0 && (
        // The pill as PillSelect draws it, with the two groups under their headings.
        <span className="pill-select">
          <select
            className="pill-select__control"
            aria-label="Skill"
            value={value.skill !== undefined && offered.includes(value.skill) ? value.skill : ""}
            disabled={disabled}
            onChange={(event) => {
              const skill = event.target.value;
              const { skill: _was, ...rest } = value;
              onChange(skill === "" || !offered.includes(skill) ? rest : { ...rest, skill });
            }}
          >
            <option value="">{AUTOPILOT_DECIDES}</option>
            {library.length > 0 && (
              <optgroup label={SKILL_GROUPS.library}>
                {library.map((skill) => (
                  <option key={skill.name} value={skill.name} title={skill.summary}>
                    {`Skill: ${skill.name}`}
                  </option>
                ))}
              </optgroup>
            )}
            {imported.length > 0 && (
              <optgroup label={SKILL_GROUPS.imported}>
                {imported.map((skill) => (
                  <option key={skill.name} value={skill.name} title={skill.summary}>
                    {`Skill: ${skill.name}`}
                  </option>
                ))}
              </optgroup>
            )}
            {own.length > 0 && (
              <optgroup label={SKILL_GROUPS.repo}>
                {own.map((skill) => (
                  <option key={skill.name} value={skill.name} title={skill.description}>
                    {`Skill: ${skill.name}`}
                  </option>
                ))}
              </optgroup>
            )}
          </select>
          <span className="pill-select__chevron" aria-hidden="true">
            <ChevronDownIcon />
          </span>
        </span>
      )}
    </span>
  );
}
