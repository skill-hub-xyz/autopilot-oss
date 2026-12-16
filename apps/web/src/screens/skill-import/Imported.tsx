import type { ImportedRow } from "@autopilot/core/screens";
import { Chip } from "../../components/Chip";
import { PlusIcon } from "../../components/icons";
import { formatAgo } from "../../lib/format";
import { useNow } from "../../lib/hooks";
import { Link } from "../../lib/router";
import { useRepoName } from "../../lib/repos";
import { NEWER_SAID } from "@autopilot/core/screens";
import { ADD_PATH, keptPathOf } from "./pages";
import { newerPagePath } from "./Newer";
import { shortCommit } from "./parts";
import "./skill-import.css";

/** Settings → Skills' imported part: Add a skill, a row per imported skill, and the switches in a repository's form. */

const onText = (on: readonly string[], repoName: (repo: string) => string | null) =>
  on.length === 0 ? "Off everywhere" : `On in ${on.map((repo) => repoName(repo) ?? repo).join(", ")}`;

/** "Add a skill", beside the library's title. */
export function AddSkillLink() {
  return (
    <Link className="button" data-variant="secondary" data-size="compact" href={ADD_PATH}>
      <PlusIcon />
      Add a skill
    </Link>
  );
}

/** The imported skills, under Autopilot's own in the library: one row each. A member reads them: no page to change one, no newer version to take. */
export function ImportedRows({ rows, unreadable, readOnly = false }: { rows: readonly ImportedRow[]; unreadable: boolean; readOnly?: boolean }) {
  const now = useNow();
  const repoName = useRepoName();
  if (rows.length === 0 && !unreadable) return null;
  return (
    <>
      <h3 className="skill-import__sub skill-import__imported">Imported</h3>
      {unreadable ? (
        <p className="skill-import__warn">The record of imported skills cannot be read, so none is shown, offered or given to a run.</p>
      ) : (
        <p className="caption">Skills from outside, each kept at the version that was read. Off in a repository until switched on there.</p>
      )}
      <ul className="skills-library">
        {rows.map((skill) => (
          <li key={skill.name} className="skills-library__skill skill-import__row">
            <span className="skill-import__row-head">
              {readOnly ? (
                <code className="skills-library__name">{skill.name}</code>
              ) : (
                <Link className="text-link skills-library__name" href={keptPathOf(skill.name)}>
                  {skill.name}
                </Link>
              )}
              {skill.programs > 0 && <span className="skill-import__program">Brings a program</span>}
              {skill.reaches !== undefined && skill.reaches > 0 && <span className="skill-import__program">Reaches outside</span>}
            </span>
            <p>{skill.description}</p>
            <p className="caption">
              From {skill.source.owner}/{skill.source.repo} at <code>{shortCommit(skill.commit)}</code> · Added by {skill.addedBy}{" "}
              {formatAgo(skill.addedAt, now)}
              {skill.moved && ` · Moved by ${skill.moved.by} ${formatAgo(skill.moved.at, now)}`} · {onText(skill.on, repoName)}
            </p>
            {skill.newer && !readOnly && <NewerMark name={skill.name} />}
          </li>
        ))}
      </ul>
    </>
  );
}

/** In a repository's form: a switch per imported skill, off until switched on, with its commit when on. Saved with the form. */
export function ImportedSwitches({ rows, on, onChange }: { rows: readonly ImportedRow[]; on: readonly string[]; onChange(on: string[]): void }) {
  if (rows.length === 0) return null;
  return (
    <>
      <span className="caption skill-import__group">Imported</span>
      {rows.map((skill) => {
        const isOn = on.includes(skill.name);
        return (
          <label key={skill.name} className="choice skill-import__switch">
            <input
              type="checkbox"
              role="switch"
              checked={isOn}
              onChange={(event) => onChange(event.target.checked ? [...on, skill.name].sort() : on.filter((name) => name !== skill.name))}
            />
            <code>{skill.name}</code>
            <span className="choice__note">{isOn ? `On, at ${shortCommit(skill.commit)}` : "Off"}</span>
            {skill.programs > 0 && <Chip>Brings a program</Chip>}
          </label>
        );
      })}
    </>
  );
}

/** "A newer version exists. See what changed": on the library's row and the skill's own page. */
export function NewerMark({ name }: { name: string }) {
  return (
    <p className="skill-import__newer">
      {NEWER_SAID.mark}{" "}
      <Link className="text-link" href={newerPagePath(name)}>
        {NEWER_SAID.see}
      </Link>
    </p>
  );
}
