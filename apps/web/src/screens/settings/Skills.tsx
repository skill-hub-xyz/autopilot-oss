import {
  CLAUDE_EFFORTS,
  CLAUDE_EFFORT_NAMES,
  CODEX_EFFORTS,
  CODEX_EFFORT_NAMES,
  CODEX_MODELS,
  MAX_INVARIANTS_PATH,
  SKILLS_SAID,
  SKILLS_STALE,
  SKILL_ROLE_NAMES,
  bindingsRefusal,
  currentBindings,
  isInvariantsPath,
  modelNameIn,
  type ImportedRow,
  type LibrarySkill,
  type RepoOwnSkillsData,
  type RepoSkillSettings,
  type RepoSkillsRow,
  type RoleBinding,
  type SkillRole,
  type SkillSuit,
  type SkillsSettingsData,
} from "@autopilot/core/screens";
import { Fragment, useEffect, useId, useState, type FormEvent } from "react";
import { ApiError, SignedOutError } from "../../api/client";
import { failureWords, useResource, useResourceCache } from "../../api/resource";
import { Button } from "../../components/Button";
import { Chip } from "../../components/Chip";
import { DataAge } from "../../components/DataAge";
import { EmptyState } from "../../components/EmptyState";
import { ExternalLink } from "../../components/ExternalLink";
import { AlertIcon, ChevronDownIcon, RefreshIcon } from "../../components/icons";
import { Notice } from "../../components/Notice";
import { PillSelect, type PillOption } from "../../components/PillSelect";
import { formatAgo } from "../../lib/format";
import { useNow } from "../../lib/hooks";
import { modelOptions, useModels } from "../../lib/models";
import { repoNamer } from "../security/labels";
import { AddSkillLink, ImportedRows, ImportedSwitches } from "../skill-import/Imported";
import { SKILLS_SETTINGS_KEY, getRepoOwnSkills, getSkillsSettings, repoOwnAddress, saveSkillsSettings } from "./skills-api";
import "./skills.css";

const SUIT_NAMES: Record<SkillSuit, string> = { feature: "Feature", bug: "Bug", chore: "Chore", security: "Security" };

const AUTHOR_EFFORTS: PillOption[] = CLAUDE_EFFORTS.map((effort) => ({ value: effort, label: CLAUDE_EFFORT_NAMES[effort] }));
const REVIEWER_MODELS: PillOption[] = CODEX_MODELS.map((model) => ({ value: model.id, label: model.name }));
const REVIEWER_EFFORTS: PillOption[] = CODEX_EFFORTS.map((effort) => ({ value: effort, label: CODEX_EFFORT_NAMES[effort] }));

/** A pill's options, with the value kept first when it is one the list does not have, so a pill never shows another. */
const withKept = (options: PillOption[], value: string, label = value): PillOption[] =>
  options.some((option) => option.value === value) ? options : [{ value, label }, ...options];

/** A form's starting values: an earlier model is shown, and saved, as the one that took its place (core's currentBindings). */
const draftOf = (settings: RepoSkillSettings): RepoSkillSettings => ({ ...structuredClone(settings), bindings: currentBindings(settings.bindings) });

/** A draft's invariants file: what the box holds, trimmed; empty is none. */
const invariantsOf = (text: string): string | null => (text.trim() === "" ? null : text.trim());

/** Why a draft would be refused, in the server's own sentences, or null. The server checks it all again. */
function refusalOf(settings: RepoSkillSettings): string | null {
  if (settings.off.includes(settings.defaultSkill)) return SKILLS_SAID.defaultOff;
  if (settings.invariants !== null && !isInvariantsPath(settings.invariants)) return SKILLS_SAID.invariants;
  return bindingsRefusal(settings.bindings, settings.sameKindAllowed);
}

/**
 * Two settings alike, whatever order their lists and keys are in. A model no longer offered is
 * alike the one that took its place: the form shows that one, and nothing is there to save.
 */
const sameSettings = (a: RepoSkillSettings, b: RepoSkillSettings) => {
  const plain = (one: RepoSkillSettings) => {
    const { imported, reviewersReadRepository, defaultImport, importedIds: _ids, importedUpTo: _upTo, ...rest } = one;
    return JSON.stringify({
      ...rest,
      bindings: currentBindings(rest.bindings),
      off: [...one.off].sort(),
      read: reviewersReadRepository === true,
      imported: [...(imported ?? [])].sort(),
      defaultImport: defaultImport ?? null,
    });
  };
  return plain(a) === plain(b);
};

/**
 * The settings as saved: an import removed from the library since is no longer on, nor the
 * default. The page does not list it, and the server refuses a switch on one that is not live.
 */
function liveOnly(settings: RepoSkillSettings, rows: readonly ImportedRow[]): RepoSkillSettings {
  const { imported, defaultImport, importedIds: _ids, importedUpTo: _upTo, ...rest } = settings;
  const live = (imported ?? []).filter((name) => rows.some((row) => row.name === name));
  // Each switch on is sent with the id of the row the page shows: the server turns it on for
  // that very add, never for one added since under the same name.
  const ids = Object.fromEntries(live.map((name) => rows.find((row) => row.name === name)!).map((row) => [row.name, row.id ?? row.addedAt]));
  return {
    ...rest,
    ...(live.length > 0 ? { imported: live, importedIds: ids } : {}),
    ...(defaultImport !== undefined && live.includes(defaultImport) ? { defaultImport } : {}),
  };
}

/**
 * The default skill: one control with two groups, Autopilot's skills and the imports switched on
 * in the form (only when there is one). The pill as PillSelect draws it.
 */
function DefaultSkillSelect({
  library,
  imported,
  value,
  onChange,
}: {
  library: readonly PillOption[];
  imported: readonly string[];
  value: string;
  onChange(name: string): void;
}) {
  return (
    <span className="pill-select">
      <select className="pill-select__control" aria-label="Default skill" value={value} onChange={(event) => onChange(event.target.value)}>
        {imported.length === 0 ? (
          library.map((option) => (
            <option key={option.value} value={option.value}>
              {option.label}
            </option>
          ))
        ) : (
          <>
            <optgroup label="Autopilot">
              {library.map((option) => (
                <option key={option.value} value={option.value}>
                  {option.label}
                </option>
              ))}
            </optgroup>
            <optgroup label="Imported">
              {imported.map((name) => (
                <option key={name} value={name}>
                  {name}
                </option>
              ))}
            </optgroup>
          </>
        )}
      </select>
      <span className="pill-select__chevron" aria-hidden="true">
        <ChevronDownIcon />
      </span>
    </span>
  );
}

function savedWords(name: string): string {
  return `Saved. From the next run started, ${name} goes by these. A run going now keeps what it started with.`;
}

/**
 * Settings → Skills: Autopilot's library, read-only, and for each repository which of its skills
 * are on, the default skill, who holds each role, whether a reviewer may be the author's kind of
 * model, and the file of its invariants. A save is one repository's, and the tab shows the answer.
 */
/**
 * Skills in Settings. An admin adds, removes and changes skills and each repository's defaults; a
 * member (Team, step 4) reads the library and each repository's settings, with none of the controls
 * that change them: they pick skills for each ticket on the Send sheet.
 */
export function Skills({ member = false }: { member?: boolean }) {
  const { data, at, loading, error, reload } = useResource(SKILLS_SETTINGS_KEY, getSkillsSettings);
  const cache = useResourceCache();
  // What a save here answered, until a newer read says so too.
  const [saved, setSaved] = useState<{ data: SkillsSettingsData; at: number } | null>(null);
  const [done, setDone] = useState<string | null>(null);
  const [picked, setPicked] = useState<string | null>(null);
  const shown = saved !== null && (at === null || at <= saved.at) ? saved.data : data;

  if (shown === null) {
    return (
      <div className="settings__section">
        <Intro at={null} failed={error !== null} loading={loading} reload={reload} />
        {error === null ? (
          <div className="skills-card" aria-busy="true" aria-label="Reading the settings">
            <span className="skeleton" aria-hidden="true" />
            <span className="skeleton" aria-hidden="true" />
          </div>
        ) : (
          <div className="card">
            <div className="card__body">
              <EmptyState
                role="alert"
                icon={<AlertIcon />}
                line="The request failed"
                detail={`The skills' settings could not be read. ${error}`}
                action={
                  <Button variant="tertiary" onClick={reload}>
                    Retry
                  </Button>
                }
              />
            </div>
          </div>
        )}
      </div>
    );
  }

  const nameOf = repoNamer(shown.repos.map((row) => row.repo));
  const row = shown.repos.find((one) => one.repo === picked) ?? shown.repos[0] ?? null;

  return (
    <div className="settings__section">
      <Intro at={saved !== null && (at === null || at <= saved.at) ? saved.at : at} failed={error !== null} loading={loading} reload={reload} />
      {error !== null && (
        <Notice
          action={
            <Button variant="tertiary" size="compact" onClick={reload}>
              Retry
            </Button>
          }
        >
          The request failed. {error} Showing the settings as they were read.
        </Notice>
      )}
      {shown.unreadable === true && <p className="caption">{SKILLS_SAID.keptUnreadable}</p>}
      {member && <p className="caption">{SKILLS_SAID.adminsOnly}</p>}
      <Library skills={shown.library} imported={shown.imported ?? []} importedUnreadable={shown.importedUnreadable === true} member={member} />
      {row === null ? (
        <section className="skills-card">
          <p className="caption">Autopilot works on no repository yet.</p>
        </section>
      ) : (
        <RepoForm
          // Another repository starts the form again; a newer read of this one is the form's to take (RepoForm).
          key={row.repo}
          row={row}
          library={shown.library}
          imported={shown.imported ?? []}
          repos={shown.repos}
          nameOf={nameOf}
          canSave={shown.canSave}
          whyNot={shown.whyNot}
          member={member}
          done={done}
          reload={reload}
          onPick={(repo) => {
            setPicked(repo);
            setDone(null);
          }}
          onEdit={() => setDone(null)}
          onSaved={(answer) => {
            const now = Date.now();
            setSaved({ data: answer, at: now });
            setDone(savedWords(nameOf(row.repo)));
            cache?.put(SKILLS_SETTINGS_KEY, answer, now);
          }}
        />
      )}
    </div>
  );
}

function Intro({ at, failed, loading, reload }: { at: number | null; failed: boolean; loading: boolean; reload: () => void }) {
  return (
    <div className="settings__intro">
      <p className="settings__lead">
        How Autopilot works a ticket: the skills it brings, and which model writes and which reviews, for each repository.
        A reviewer is never the model that wrote the work.
      </p>
      <div className="settings__meta">
        <DataAge at={at} failed={failed} />
        <Button variant="tertiary" size="compact" icon={<RefreshIcon />} disabled={loading} onClick={reload}>
          {loading ? "Refreshing" : "Refresh"}
        </Button>
      </div>
    </div>
  );
}

const rolesText = (roles: readonly SkillRole[]) => roles.map((role) => SKILL_ROLE_NAMES[role]).join(", ");

/** The library: what each of Autopilot's skills is for, its roles and the tickets it suits. Read-only. */
function Library({
  skills,
  imported,
  importedUnreadable,
  member,
}: {
  skills: readonly LibrarySkill[];
  imported: readonly ImportedRow[];
  importedUnreadable: boolean;
  member: boolean;
}) {
  const ids = useId();
  return (
    <section className="skills-card" aria-labelledby={`${ids}-title`}>
      <div className="skills-repo__head">
        <h2 className="runs-form__title" id={`${ids}-title`}>
          Library
        </h2>
        {!member && <AddSkillLink />}
      </div>
      <p className="caption">Autopilot's own skills. Each run is given the ones switched on for its repository, beside the repository's own.</p>
      <ul className="skills-library">
        {skills.map((skill) => (
          <li key={skill.name} className="skills-library__skill">
            <code className="skills-library__name">{skill.name}</code>
            <p>{skill.summary}</p>
            <p className="caption">Roles: {rolesText(skill.roles)}</p>
            <p className="skills-library__suits">
              <span className="caption">Suits</span>
              {skill.suits.map((suit) => (
                <Chip key={suit}>{SUIT_NAMES[suit] ?? suit}</Chip>
              ))}
            </p>
          </li>
        ))}
      </ul>
      <ImportedRows rows={imported} unreadable={importedUnreadable} readOnly={member} />
    </section>
  );
}

/** Which skill a run uses, in the order chooseSkill (core's skill-library.ts) goes by. */
const SKILL_ORDER =
  "Which skill a run uses: the one picked for the ticket, else this repository's own skill that fits, else the default skill below.";

/** The default skill's help line, as the repository's own skills stand: some, none, or not known. */
function defaultSkillHint(own: number | null): string {
  if (own === null) return "Used when you leave the skill to Autopilot and none of the repository's own skills fits, or it has none. Its rubrics judge every run.";
  if (own === 0) return "Used when you leave the skill to Autopilot and this repository has no skill of its own. Its rubrics judge every run.";
  return "Used when you leave the skill to Autopilot and none of this repository's own skills fits. Its rubrics judge every run.";
}

/** A path that may break after each slash on a narrow screen, rather than inside a name. */
const breakable = (path: string) =>
  path.split("/").map((part, at, parts) => (
    <Fragment key={at}>
      {part}
      {at < parts.length - 1 && (
        <>
          /<wbr />
        </>
      )}
    </Fragment>
  ));

const commandsText = (count: number) => `${count === 1 ? "1 command" : `${count} commands`} in`;

/**
 * The repository's own part: its skills, read-only, each with its description, its file on
 * GitHub, and that a run left to Autopilot uses it when it fits; and in one line each what else
 * the branch gives a run (CLAUDE.md, AGENTS.md) and what runs leave alone (its commands). When
 * GitHub cannot be read, one line says so, with when it was last read, and the last read stays.
 */
function OwnSkills({ own, loading, error, reload }: { own: RepoOwnSkillsData | null; loading: boolean; error: string | null; reload(): void }) {
  const now = useNow();
  const ids = useId();
  const read = own?.read ?? null;
  const failed = own?.failed === true || error !== null;
  const rules = read === null ? [] : [read.claudeMd !== null ? "CLAUDE.md" : null, read.agentsMd !== null ? "AGENTS.md" : null].filter((one) => one !== null);
  return (
    <section className="field skills-own" aria-labelledby={`${ids}-own`}>
      <h3 className="field__label" id={`${ids}-own`}>
        This repository's own skills
      </h3>
      {failed && (
        <Notice
          action={
            <Button variant="tertiary" size="compact" disabled={loading} onClick={reload}>
              Retry
            </Button>
          }
        >
          {own?.failed !== true
            ? `This repository's own skills could not be read. ${error ?? ""}`
            : read === null
              ? "GitHub could not be read, so this repository's own skills are not known yet."
              : `GitHub could not be read. Showing what was read ${formatAgo(read.at, now)}.`}
        </Notice>
      )}
      {read === null ? (
        !failed && (
          <div aria-busy="true" aria-label="Reading the repository">
            <span className="skeleton" aria-hidden="true" />
          </div>
        )
      ) : (
        <>
          {read.skills.length === 0 ? (
            <p className="caption">
              This repository has no skills of its own (<code>.claude/skills/</code>). Runs use the default skill below
              {rules.length > 0 ? `, and follow its ${rules.join(" and ")}.` : "."}
            </p>
          ) : (
            <>
              <p className="caption">
                From its {read.branch} branch. They live in the repository and are changed there.
              </p>
              <ul className="skills-library">
                {read.skills.map((skill) => (
                  <li key={skill.name} className="skills-library__skill">
                    <span className="skills-own__head">
                      <code className="skills-library__name">{skill.name}</code>
                      <Chip>Used when left to Autopilot</Chip>
                    </span>
                    <p>{skill.description}</p>
                    <p className="caption">
                      <ExternalLink href={skill.url}>
                        <code>{breakable(skill.path)}</code>
                      </ExternalLink>
                    </p>
                  </li>
                ))}
              </ul>
            </>
          )}
          <ul className="skills-own__files caption" aria-label="Also from the repository">
            {read.claudeMd !== null && (
              <li>
                <ExternalLink href={read.claudeMd}>
                  <code>CLAUDE.md</code>
                </ExternalLink>{" "}
                <span>at the root: every run reads it first.</span>
              </li>
            )}
            {read.agentsMd !== null && (
              <li>
                <ExternalLink href={read.agentsMd}>
                  <code>AGENTS.md</code>
                </ExternalLink>{" "}
                <span>at the root: every run reads it {read.claudeMd !== null ? "next" : "first"}.</span>
              </li>
            )}
            {read.claudeMd === null && read.agentsMd === null && (
              <li>
                <span>
                  No <code>CLAUDE.md</code> or <code>AGENTS.md</code> at the root: runs have no repository rules to follow.
                </span>
              </li>
            )}
            {read.commands > 0 && (
              <li>
                <span>
                  {commandsText(read.commands)} <code>.claude/commands/</code>: for people to call. Runs do not use them.
                </span>
              </li>
            )}
          </ul>
        </>
      )}
    </section>
  );
}

function RoleFields({
  role,
  binding,
  models,
  efforts,
  hint,
  nameOf = (model) => model,
  onChange,
}: {
  role: SkillRole;
  binding: RoleBinding;
  models: PillOption[];
  efforts: PillOption[];
  hint?: string;
  /** A kept model the list does not have, as people name it. */
  nameOf?(model: string): string;
  onChange(binding: RoleBinding): void;
}) {
  const name = SKILL_ROLE_NAMES[role];
  return (
    <fieldset className="field">
      <legend className="field__label">{name}</legend>
      <span className="skills-role">
        <PillSelect label={`${name}'s model`} value={binding.model} options={withKept(models, binding.model, nameOf(binding.model))} onChange={(model) => onChange({ ...binding, model })} />
        <PillSelect label={`${name}'s effort`} value={binding.effort} options={withKept(efforts, binding.effort)} onChange={(effort) => onChange({ ...binding, effort })} />
      </span>
      {hint !== undefined && <span className="field__hint">{hint}</span>}
    </fieldset>
  );
}

function RepoForm({
  row,
  library,
  imported,
  repos,
  nameOf,
  canSave,
  whyNot,
  member,
  done,
  reload,
  onPick,
  onEdit,
  onSaved,
}: {
  row: RepoSkillsRow;
  library: readonly LibrarySkill[];
  imported: readonly ImportedRow[];
  repos: readonly RepoSkillsRow[];
  nameOf(repo: string): string;
  canSave: boolean;
  whyNot: string | null;
  /** A member reads the settings: no Save, and no line that they cannot be saved. */
  member: boolean;
  done: string | null;
  reload(): void;
  onPick(repo: string): void;
  onEdit(): void;
  onSaved(answer: SkillsSettingsData): void;
}) {
  const now = useNow();
  const ids = useId();
  // The author's models: the frame's, those that come with Autopilot and those added in Settings, Models.
  const frameModels = useModels();
  // The repository's own skills, read from GitHub by the server as the Send sheet's are.
  const own = useResource(row.key === null ? null : repoOwnAddress(row.key), (signal) => getRepoOwnSkills(row.key!, signal));
  // A server from before this part has none to give: the part is left out, as it was.
  const ownData = own.data === null || "before" in own.data ? null : own.data;
  const ownCount = ownData?.read?.skills.length ?? null;
  // The row the form started from: its revision goes with a save, so a save over a newer one is refused.
  const [base, setBase] = useState(row);
  const [draft, setDraft] = useState<RepoSkillSettings>(() => draftOf(row.settings));
  const [invariants, setInvariants] = useState(row.settings.invariants ?? "");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // The server said the settings were saved by someone else since this form read them.
  const [stale, setStale] = useState(false);

  const settings: RepoSkillSettings = { ...draft, invariants: invariantsOf(invariants) };
  const unchanged = sameSettings(settings, base.settings);
  const restart = (from: RepoSkillsRow) => {
    setBase(from);
    setDraft(draftOf(from.settings));
    setInvariants(from.settings.invariants ?? "");
    setError(null);
    setStale(false);
  };
  // A newer read (a save here, or by someone else) is taken while nothing is changed in the form.
  // With a change in it, what the person typed stays, and a save of it is refused and says why.
  useEffect(() => {
    if (unchanged && !busy && (row.revision !== base.revision || !sameSettings(row.settings, base.settings))) restart(row);
  }, [row]);
  const change = (part: Partial<RepoSkillSettings>) => {
    setDraft((before) => ({ ...before, ...part }));
    setError(null);
    onEdit();
  };
  // Off is the field left out, as the server keeps it, so switching it on and off again is no change.
  const setReviewersRead = (read: boolean) =>
    setDraft((before) => {
      const { reviewersReadRepository: _was, ...rest } = before;
      setError(null);
      onEdit();
      return read ? { ...rest, reviewersReadRepository: true } : rest;
    });
  const setBinding = (role: SkillRole, binding: RoleBinding) => change({ bindings: { ...draft.bindings, [role]: binding } });
  const on = library.filter((skill) => !draft.off.includes(skill.name));
  // Imports switched on in the form that are live in the library: the default control's group.
  const importsOn = (draft.imported ?? []).filter((name) => imported.some((row) => row.name === name));
  // A default import removed from the library is no one's default: it is not shown, and not saved.
  const defaultImport = draft.defaultImport !== undefined && importsOn.includes(draft.defaultImport) ? draft.defaultImport : null;
  const tooLong = invariants.trim().length > MAX_INVARIANTS_PATH;

  async function submit(event: FormEvent) {
    event.preventDefault();
    if (busy || !canSave) return;
    const refused = refusalOf(settings);
    if (refused !== null) {
      setError(refused);
      return;
    }
    setError(null);
    setStale(false);
    setBusy(true);
    try {
      const answer = await saveSkillsSettings({ repo: row.repo, settings: liveOnly(settings, imported), revision: base.revision ?? null });
      setBusy(false);
      const kept = answer.repos.find((one) => one.repo === row.repo);
      if (kept) restart(kept);
      onSaved(answer);
    } catch (cause) {
      if (cause instanceof SignedOutError) return;
      setBusy(false);
      setStale(cause instanceof ApiError && cause.status === 409 && cause.message === SKILLS_STALE);
      setError(failureWords(cause));
    }
  }

  const changed =
    row.savedBy !== null && row.savedAt !== null
      ? `Last saved by ${row.savedBy} ${formatAgo(row.savedAt, now)}.`
      : "Nobody has changed these, so they are the defaults.";

  return (
    <form className="skills-card" onSubmit={submit} noValidate aria-labelledby={`${ids}-title`}>
      <div className="skills-repo__head">
        <h2 className="runs-form__title" id={`${ids}-title`}>
          Repository
        </h2>
        <PillSelect
          label="Repository"
          value={row.repo}
          options={repos.map((one) => ({ value: one.repo, label: nameOf(one.repo) }))}
          onChange={onPick}
        />
      </div>
      {done !== null && (
        <p className="runs-form__done" role="status">
          {done}
        </p>
      )}
      <p className="caption">{SKILL_ORDER}</p>
      {row.key !== null && (own.data === null || !("before" in own.data)) && (
        <OwnSkills own={ownData} loading={own.loading} error={own.error} reload={own.reload} />
      )}
      <fieldset className="skills-repo__fields" disabled={!canSave}>
        <legend className="visually-hidden">{nameOf(row.repo)}'s skills</legend>

        <fieldset className="field">
          <legend className="field__label">Library skills</legend>
          {library.map((skill) => {
            const isDefault = skill.name === draft.defaultSkill;
            const isOn = !draft.off.includes(skill.name);
            return (
              <label key={skill.name} className="choice">
                <input
                  type="checkbox"
                  role="switch"
                  checked={isOn}
                  disabled={isDefault}
                  onChange={(event) =>
                    change({ off: event.target.checked ? draft.off.filter((name) => name !== skill.name) : [...draft.off, skill.name] })
                  }
                />
                <code>{skill.name}</code>
                <span className="choice__note">{isDefault ? (defaultImport !== null ? "On: its rubrics judge every run" : "On: the default skill") : isOn ? "On" : "Off"}</span>
              </label>
            );
          })}
          <ImportedSwitches
            rows={imported}
            on={draft.imported ?? []}
            onChange={(next) =>
              setDraft((before) => {
                // Switched off, an import is no longer the default either.
                const { imported: _was, defaultImport, ...rest } = before;
                setError(null);
                onEdit();
                const kept = defaultImport !== undefined && next.includes(defaultImport) ? { defaultImport } : {};
                return next.length > 0 ? { ...rest, imported: next, ...kept } : rest;
              })
            }
          />
        </fieldset>

        <div className="field">
          <span className="field__label" id={`${ids}-default`}>
            Default skill
          </span>
          <span>
            <DefaultSkillSelect
              library={withKept(
                on.map((skill) => ({ value: skill.name, label: skill.name })),
                draft.defaultSkill,
              )}
              imported={importsOn}
              value={defaultImport ?? draft.defaultSkill}
              onChange={(name) =>
                setDraft((before) => {
                  const { defaultImport: _was, ...rest } = before;
                  setError(null);
                  onEdit();
                  // One of Autopilot's: the default and its rubrics. An import: the writer's guide only.
                  return importsOn.includes(name) ? { ...rest, defaultImport: name } : { ...rest, defaultSkill: name };
                })
              }
            />
          </span>
          <span className="field__hint">
            {defaultImport !== null
              ? `Reviews keep ${draft.defaultSkill}'s rubrics: an imported skill guides the writer only. To change the rubrics, choose one of Autopilot's skills, then the imported one again.`
              : defaultSkillHint(ownCount)}
          </span>
        </div>

        <RoleFields
          role="author"
          binding={draft.bindings.author}
          models={modelOptions(frameModels)}
          nameOf={(model) => modelNameIn(frameModels, model)}
          efforts={AUTHOR_EFFORTS}
          hint="What the Send sheet starts with. Each ticket can pick another."
          onChange={(binding) => setBinding("author", binding)}
        />
        <RoleFields
          role="planReviewer"
          binding={draft.bindings.planReviewer}
          models={REVIEWER_MODELS}
          efforts={REVIEWER_EFFORTS}
          onChange={(binding) => setBinding("planReviewer", binding)}
        />
        <RoleFields
          role="codeReviewer"
          binding={draft.bindings.codeReviewer}
          models={REVIEWER_MODELS}
          efforts={REVIEWER_EFFORTS}
          onChange={(binding) => setBinding("codeReviewer", binding)}
        />

        <fieldset className="field">
          <legend className="field__label">Same kind of model</legend>
          <label className="choice">
            <input
              type="checkbox"
              role="switch"
              checked={draft.sameKindAllowed}
              onChange={(event) => change({ sameKindAllowed: event.target.checked })}
            />
            <span className="skills-choice__words">
              <span>Let a reviewer be the same kind of model as the author. Never the same model.</span>
              <span className="choice__note">Off by default</span>
            </span>
          </label>
        </fieldset>

        <fieldset className="field">
          <legend className="field__label">The reviewers' copy</legend>
          <label className="choice">
            <input
              type="checkbox"
              role="switch"
              aria-describedby={`${ids}-reviewers-read-hint`}
              checked={draft.reviewersReadRepository === true}
              onChange={(event) => setReviewersRead(event.target.checked)}
            />
            <span className="skills-choice__words">
              <span>Let reviewers read the repository</span>
              <span className="choice__note">{draft.reviewersReadRepository === true ? "On" : "Off by default"}</span>
            </span>
          </label>
          <span className="field__hint" id={`${ids}-reviewers-read-hint`}>
            On, the reviewer's model (Codex, from OpenAI) is given the repository's files at the commit it reviews, not only the
            change. Off, it is given the ticket, the change and the invariants file.
          </span>
        </fieldset>

        <div className="field">
          <span className="skills-invariants__label">
            <label className="field__label" htmlFor={`${ids}-invariants`}>
              Invariants file
            </label>
            <span className="caption" data-over={tooLong || undefined} aria-live="polite">
              {invariants.trim().length} / {MAX_INVARIANTS_PATH}
            </span>
          </span>
          <input
            id={`${ids}-invariants`}
            aria-describedby={`${ids}-invariants-hint`}
            aria-invalid={tooLong || undefined}
            className="field__input skills-invariants__input"
            type="text"
            spellCheck={false}
            autoComplete="off"
            placeholder="docs/invariants.md"
            value={invariants}
            onChange={(event) => {
              setInvariants(event.target.value);
              setError(null);
              onEdit();
            }}
          />
          <span className="field__hint" id={`${ids}-invariants-hint`}>
            The rules a change must never break. Plans and reviews are checked against it.
            {tooLong ? ` It is longer than ${MAX_INVARIANTS_PATH} characters: shorten it to save.` : ""}
          </span>
        </div>
      </fieldset>

      {!canSave && !member && (
        <p className="runs-form__error" role="alert">
          These cannot be saved yet. {whyNot ?? ""}
        </p>
      )}
      {!member && (
        <div className="runs-form__actions">
          <Button variant="primary" type="submit" disabled={busy || !canSave || unchanged}>
            {busy ? "Saving" : "Save"}
          </Button>
        </div>
      )}
      {error !== null && (
        <p className="runs-form__error" role="alert">
          {error}
        </p>
      )}
      {stale && (
        <div className="runs-form__actions">
          <Button
            variant="tertiary"
            size="compact"
            icon={<RefreshIcon />}
            onClick={() => {
              // Theirs, as read last, then as read again: the form takes the next read.
              restart(row);
              reload();
            }}
          >
            Reload
          </Button>
        </div>
      )}
      {!member && <p className="caption">{changed} A save holds from the next run started. A run going on keeps what it started with.</p>}
    </form>
  );
}
