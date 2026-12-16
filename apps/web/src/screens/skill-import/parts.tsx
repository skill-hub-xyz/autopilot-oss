import type { ShownSkillFile, SkillLicence, SkillReadingData, SkillSource } from "@autopilot/core/screens";
import { useId, type ReactNode } from "react";
import { CheckIcon, ChevronLeftIcon } from "../../components/icons";
import { Link } from "../../lib/router";
import "../settings/settings.css";
import "../settings/skills.css";
import "./skill-import.css";

/**
 * The parts Add a skill and an imported skill's page share. Everything a skill brings is the
 * outside world's: its name, description, licence and files are shown as text only, never as
 * markup and never as a link.
 */

export const SKILLS_TAB = "/settings?tab=skills";

/** "12 Nov 2026" */
export const dayOf = (iso: string) => new Date(iso).toLocaleDateString("en-GB", { day: "numeric", month: "short", year: "numeric" });

export const shortCommit = (commit: string) => commit.slice(0, 7);

const sizeOf = (bytes: number) => (bytes < 1000 ? `${bytes} bytes` : `${(bytes / 1000).toFixed(1)} KB`);

/** The way back to Settings → Skills. */
export function BackToSkills() {
  return (
    <Link className="skill-import__back text-link" href={SKILLS_TAB}>
      <ChevronLeftIcon />
      Skills
    </Link>
  );
}

/** The two steps of Add a skill, as a line: where the person is. */
export function Steps({ at }: { at: 1 | 2 }) {
  const steps = ["Find it", "Read it"];
  return (
    <ol className="skill-import__steps" aria-label="Steps">
      {steps.map((step, index) => (
        <li key={step} data-at={index + 1 === at || undefined} data-done={index + 1 < at || undefined}>
          <span className="skill-import__step-num" aria-hidden="true">
            {index + 1 < at ? <CheckIcon /> : index + 1}
          </span>
          {step}
        </li>
      ))}
    </ol>
  );
}

/** "example-org/agent-skills  skills/safe-migrations": as text. */
export function SourceText({ source }: { source: SkillSource }) {
  return (
    <span className="skill-import__source">
      <span>
        {source.owner}/{source.repo}
      </span>
      <span className="skill-import__path">{source.path === "" ? "its top folder" : source.path}</span>
    </span>
  );
}

function licenceText(licence: SkillLicence): ReactNode {
  if (licence.where === "none" || licence.name === null) {
    return <span className="skill-import__warn">{licence.where === "folder" ? `In ${licence.file ?? "a file"}, with no name in it. Check you may use it.` : "None given. Check you may use it."}</span>;
  }
  const where = licence.where === "skill" ? "as the skill says" : licence.where === "folder" ? `in its ${licence.file ?? "licence file"}` : "the repository's";
  return (
    <>
      {licence.name} <span className="caption">{where}</span>
    </>
  );
}

/** Where it comes from, the exact version, its licence and what it asks to use. */
export function Facts({ skill, extra }: { skill: Pick<SkillReadingData, "source" | "commit" | "committedAt" | "licence" | "asksToUse">; extra?: ReactNode }) {
  return (
    <dl className="skill-import__facts">
      <dt>From</dt>
      <dd>
        <SourceText source={skill.source} />
      </dd>
      <dt>Version</dt>
      <dd>
        <code>{shortCommit(skill.commit)}</code>, {dayOf(skill.committedAt)}
        <span className="caption"> Autopilot keeps its own copy of this version.</span>
      </dd>
      <dt>Licence</dt>
      <dd>{licenceText(skill.licence)}</dd>
      <dt>Asks to use</dt>
      <dd>
        {skill.asksToUse === null ? (
          "Nothing named"
        ) : (
          <>
            <code>{skill.asksToUse}</code>
            <span className="caption"> Shown only. A run's tools stay what Autopilot allows.</span>
          </>
        )}
      </dd>
      {extra}
    </dl>
  );
}

const kindOf = (file: ShownSkillFile) => (file.program ? "program" : file.path === "SKILL.md" ? "instructions" : file.text === null ? "asset" : "reference");

const KIND_WORDS = {
  instructions: "Instructions",
  program: "A program the agent may run",
  reference: "Reference",
  asset: "A file it uses",
} as const;

/** Every file the skill brings, each as written. Instructions and programs are open; the rest are a click away. */
export function Files({ files }: { files: readonly ShownSkillFile[] }) {
  const ids = useId();
  const programs = files.filter((file) => file.program).length;
  // SKILL.md first, then by path.
  const ordered = [...files].sort((a, b) => (a.path === "SKILL.md" ? -1 : b.path === "SKILL.md" ? 1 : a.path < b.path ? -1 : 1));
  return (
    <section className="skills-card" aria-labelledby={`${ids}-title`}>
      <h2 className="runs-form__title" id={`${ids}-title`}>
        Everything it brings
      </h2>
      <p className="caption">
        {files.length === 1 ? "One file" : `${files.length} files`}
        {programs > 0 ? `, ${programs === 1 ? "one of them a program" : `${programs} of them programs`} the agent may run.` : ", no programs."} Each is
        shown as written.
      </p>
      <ul className="skill-import__files">
        {ordered.map((file) => {
          const kind = kindOf(file);
          return (
            <li key={file.path}>
              <details open={kind === "instructions" || kind === "program"}>
                <summary className="skill-import__file">
                  <code>{file.path}</code>
                  {kind === "program" ? <span className="skill-import__program">{KIND_WORDS.program}</span> : <span className="caption">{KIND_WORDS[kind]}</span>}
                  <span className="caption skill-import__size">{sizeOf(file.bytes)}</span>
                </summary>
                {file.text === null ? (
                  <p className="caption">Not text, so not shown.</p>
                ) : (
                  <pre className="skill-import__text" tabIndex={0}>
                    {file.text
                      .replace(/\n$/, "")
                      .split("\n")
                      .map((line, index) => (
                        <span key={index} className="skill-import__line">
                          <span className="skill-import__line-num" aria-hidden="true">
                            {index + 1}
                          </span>
                          <span>{line === "" ? " " : line}</span>
                          {"\n"}
                        </span>
                      ))}
                  </pre>
                )}
              </details>
            </li>
          );
        })}
      </ul>
    </section>
  );
}

/** What an imported skill can and cannot do in a run. */
export function AuthorOnly() {
  return (
    <p className="caption">
      An imported skill guides the model that writes. Reviews stay Autopilot's own, by another model, and no skill can switch them off. A run is
      given it only while Claude's sign-in is kept out of the agent's reach.
    </p>
  );
}
