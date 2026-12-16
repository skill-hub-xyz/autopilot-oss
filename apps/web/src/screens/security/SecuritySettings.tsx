import { SCAN_EVERY, checkSecuritySettings } from "@autopilot/core/screens";
import { useId, useState, type FormEvent, type ReactNode } from "react";
import { SignedOutError } from "../../api/client";
import { failureWords, useResource, useResourceCache } from "../../api/resource";
import type {
  RepoScanWhen,
  SaveSecuritySettingsRequest,
  ScanEvery,
  ScanSchedule,
  ScanWhen,
  SecuritySettingsData,
} from "../../api/types";
import { Button } from "../../components/Button";
import { Chip } from "../../components/Chip";
import { DataAge } from "../../components/DataAge";
import { EmptyState } from "../../components/EmptyState";
import { AlertIcon, RefreshIcon } from "../../components/icons";
import { Notice } from "../../components/Notice";
import { PillSelect } from "../../components/PillSelect";
import { formatAgo, plural } from "../../lib/format";
import { useNow } from "../../lib/hooks";
import { SECURITY_SETTINGS_KEY, getSecuritySettings, isNotThere, saveSecuritySettings } from "./api";
import { kindPlural, repoNamer } from "./labels";
import { NotThereYet } from "./parts";
import "./security.css";

const WEEKDAYS = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"] as const;
const HOURS = Array.from({ length: 24 }, (_, hour) => hour);
const EVERY_LABEL: Record<ScanEvery, string> = { off: "only when asked", day: "every day", week: "every week" };

const hourText = (hour: number): string => `${String(hour).padStart(2, "0")}:00`;

/** "every day at 06:00 UTC", "every Monday at 06:00 UTC", or that none is set. */
function scheduleWords(schedule: ScanSchedule): string {
  if (schedule.every === "off") return "on no schedule";
  const day = schedule.every === "day" ? "day" : (WEEKDAYS[schedule.weekday] ?? "week");
  return `every ${day} at ${hourText(schedule.hour)} UTC`;
}

/**
 * The same hour where the person is, said beside the UTC one: "22:00 on Sunday, your time".
 * It is worked out for this week, so it moves with the clocks.
 */
function localWords(schedule: ScanSchedule, now: number): string {
  const at = new Date(now);
  at.setUTCHours(schedule.hour, 0, 0, 0);
  if (schedule.every === "week") at.setUTCDate(at.getUTCDate() + ((schedule.weekday - at.getUTCDay() + 7) % 7));
  const time = at.toLocaleTimeString(undefined, { hour: "2-digit", minute: "2-digit" });
  if (schedule.every === "week") return `${time} on ${at.toLocaleDateString(undefined, { weekday: "long" })}, your time`;
  return `${time}, your time`;
}

/** What the form holds. */
interface Draft {
  when: ScanWhen;
  each: RepoScanWhen[];
  autoTicket: boolean;
  /** Each source's key, and whether it is on. */
  sources: Record<string, boolean>;
}

const draftOf = (kept: SecuritySettingsData): Draft => ({
  when: kept.when,
  each: kept.each,
  autoTicket: kept.autoTicket.on,
  sources: Object.fromEntries(kept.sources.map((source) => [source.key, source.on])),
});

const requestOf = (kept: SecuritySettingsData, draft: Draft): SaveSecuritySettingsRequest => ({
  when: draft.when,
  each: draft.each,
  autoTicket: { on: draft.autoTicket },
  sources: kept.sources.map((source) => ({ key: source.key, on: draft.sources[source.key] ?? source.on })),
});

/** When scans run, for all repositories or for one: a schedule, and each pull request Autopilot opens. */
function WhenFields({
  value,
  now,
  onChange,
  end,
}: {
  value: ScanWhen;
  now: number;
  onChange(value: ScanWhen): void;
  /** What stands at the end of the last line: one repository's Remove. */
  end?: ReactNode;
}) {
  const ids = useId();
  const { schedule } = value;
  const set = (part: Partial<ScanSchedule>) => onChange({ ...value, schedule: { ...schedule, ...part } });
  return (
    <div className="sec-when">
      {/* The schedule reads as a sentence: "Scan every week on Monday at 06:00 UTC". */}
      <div className="sec-when__row">
        <span className="sec-when__pair">
          <span>Scan</span>
          <PillSelect
            label="How often"
            value={schedule.every}
            options={SCAN_EVERY.map((each) => ({ value: each, label: EVERY_LABEL[each] }))}
            onChange={(picked) => set({ every: SCAN_EVERY.find((each) => each === picked) ?? "off" })}
          />
        </span>
        {schedule.every === "week" && (
          <span className="sec-when__pair">
            <span>on</span>
            <PillSelect
              label="Day of the week"
              value={String(schedule.weekday)}
              options={WEEKDAYS.map((name, index) => ({ value: String(index), label: name }))}
              onChange={(picked) => set({ weekday: Number(picked) })}
            />
          </span>
        )}
        {schedule.every !== "off" && (
          <span className="sec-when__pair">
            <span>at</span>
            <PillSelect
              label="Hour, in UTC"
              value={String(schedule.hour)}
              options={HOURS.map((hour) => ({ value: String(hour), label: `${hourText(hour)} UTC` }))}
              onChange={(picked) => set({ hour: Number(picked) })}
            />
          </span>
        )}
      </div>
      {schedule.every !== "off" && (
        <p className="field__hint" id={`${ids}-local`}>
          {hourText(schedule.hour)} UTC is {localWords(schedule, now)}.
        </p>
      )}
      <div className="sec-when__last">
        <label className="choice">
          <input type="checkbox" checked={value.onPull} onChange={(event) => onChange({ ...value, onPull: event.target.checked })} />
          <span>Also scan each pull request Autopilot opens</span>
        </label>
        {end}
      </div>
    </div>
  );
}

function SettingsForm({
  kept,
  done,
  onEdit,
  onSaved,
}: {
  kept: SecuritySettingsData;
  /** What the last save came to, said until the form is changed. */
  done: string | null;
  onEdit(): void;
  onSaved(answer: SecuritySettingsData): void;
}) {
  const now = useNow();
  const ids = useId();
  const [draft, setDraft] = useState<Draft>(() => draftOf(kept));
  const [adding, setAdding] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const change = (part: Partial<Draft>) => {
    setDraft((before) => ({ ...before, ...part }));
    setError(null);
    onEdit();
  };
  const request = requestOf(kept, draft);
  const unchanged = JSON.stringify(request) === JSON.stringify(requestOf(kept, draftOf(kept)));
  const nameOf = repoNamer(kept.repos);
  const listed = new Set(draft.each.map((one) => one.repo));
  const free = kept.repos.filter((repo) => !listed.has(repo));
  const pick = free.includes(adding) ? adding : (free[0] ?? "");

  async function submit(event: FormEvent) {
    event.preventDefault();
    if (busy || !kept.canSave) return;
    const checked = checkSecuritySettings(request);
    if (!checked.ok) {
      setError(checked.why);
      return;
    }
    setError(null);
    setBusy(true);
    try {
      const answer = await saveSecuritySettings(checked.value);
      setBusy(false);
      onSaved(answer);
    } catch (cause) {
      if (cause instanceof SignedOutError) return;
      setBusy(false);
      setError(failureWords(cause));
    }
  }

  const changed =
    kept.changedBy !== null && kept.changedAt !== null
      ? `Last changed by ${kept.changedBy} ${formatAgo(kept.changedAt, now)}.`
      : "Nobody has changed these yet.";

  return (
    <form className="sec-settings" onSubmit={submit} noValidate>
      {done !== null && (
        <p className="runs-form__done" role="status">
          {done}
        </p>
      )}
      <fieldset className="sec-settings__fields" disabled={!kept.canSave}>
        <legend className="visually-hidden">Security settings</legend>

        <section className="sec-settings__card" aria-labelledby={`${ids}-when`}>
          <h2 className="runs-form__title" id={`${ids}-when`}>
            When scans run
          </h2>
          <p className="caption">
            A scan can always be started by hand, with Scan now on Security's Repositories tab. What is set here adds to that.
          </p>
          <fieldset className="field">
            <legend className="field__label">All repositories</legend>
            <WhenFields value={draft.when} now={now} onChange={(when) => change({ when })} />
          </fieldset>

          <div className="field">
            <h3 className="field__label">One repository differently</h3>
            {draft.each.length === 0 && <p className="field__hint">None: every repository goes by the setting above.</p>}
            {draft.each.map((one) => (
              <fieldset key={one.repo} className="sec-each">
                <legend className="sec-each__name">{nameOf(one.repo)}</legend>
                <WhenFields
                  value={{ schedule: one.schedule, onPull: one.onPull }}
                  now={now}
                  onChange={(when) => change({ each: draft.each.map((other) => (other.repo === one.repo ? { repo: one.repo, ...when } : other)) })}
                  end={
                    <Button
                      variant="ghost"
                      size="compact"
                      aria-label={`Remove ${nameOf(one.repo)}'s own setting`}
                      onClick={() => change({ each: draft.each.filter((other) => other.repo !== one.repo) })}
                    >
                      Remove
                    </Button>
                  }
                />
              </fieldset>
            ))}
            {free.length > 0 && (
              <div className="sec-when__row">
                <PillSelect
                  label="Repository to set differently"
                  value={pick}
                  options={free.map((repo) => ({ value: repo, label: nameOf(repo) }))}
                  onChange={setAdding}
                />
                <Button
                  variant="tertiary"
                  size="compact"
                  onClick={() => {
                    if (pick !== "") change({ each: [...draft.each, { repo: pick, ...draft.when }] });
                  }}
                >
                  Set it differently
                </Button>
              </div>
            )}
          </div>
        </section>

        <section className="sec-settings__card" aria-labelledby={`${ids}-tickets`}>
          <h2 className="runs-form__title" id={`${ids}-tickets`}>
            Tickets by themselves
          </h2>
          <label className="choice">
            <input type="checkbox" checked={draft.autoTicket} onChange={(event) => change({ autoTicket: event.target.checked })} />
            <span className="sec-choice__words">
              <span>Make a ticket for each new critical or high finding</span>
              <span className="choice__note">Off at first</span>
            </span>
          </label>
          <p className="caption">
            On, a scan that finds a new critical or high finding makes its ticket in Linear. The ticket is only made: nothing is
            started, and a person starts it. Off, a ticket is made only when someone asks for one on the finding's page.
          </p>
        </section>

        <section className="sec-settings__card" aria-labelledby={`${ids}-sources`}>
          <h2 className="runs-form__title" id={`${ids}-sources`}>
            Sources
          </h2>
          <p className="caption">
            Where findings come from. What several sources report of one vulnerability shows as one finding, with each source
            named on it.
          </p>
          <ul className="sec-sources-list">
            {kept.sources.map((source) => (
              <li key={source.key} className="sec-source">
                <label className="choice sec-source__name">
                  <input
                    type="checkbox"
                    checked={draft.sources[source.key] ?? source.on}
                    onChange={(event) => change({ sources: { ...draft.sources, [source.key]: event.target.checked } })}
                  />
                  <span className="sec-strong">{source.name}</span>
                </label>
                <div className="sec-source__about">
                  <p>{source.what}</p>
                  {source.note !== null && <p className="caption">{source.note}</p>}
                  {source.kinds.length > 0 && (
                    <p className="sec-source__kinds">
                      {source.kinds.map((kind) => (
                        <Chip key={kind}>{kindPlural(kind)}</Chip>
                      ))}
                    </p>
                  )}
                </div>
              </li>
            ))}
          </ul>
        </section>
      </fieldset>

      {!kept.canSave && (
        <p className="runs-form__error" role="alert">
          These cannot be saved yet. {kept.whyNot ?? ""}
        </p>
      )}
      {error !== null && (
        <p className="runs-form__error" role="alert">
          {error}
        </p>
      )}
      <div className="runs-form__actions">
        <Button variant="primary" type="submit" disabled={busy || !kept.canSave || unchanged}>
          {busy ? "Saving" : "Save"}
        </Button>
      </div>
      <p className="caption">{changed} A save holds from the next scan. A scan going now goes on as it was started.</p>
    </form>
  );
}

function Intro({ at, failed, loading, reload }: { at: string | null; failed: boolean; loading: boolean; reload: () => void }) {
  return (
    <div className="settings__intro">
      <p className="settings__lead">
        When Autopilot scans the repositories it can see, whether it makes tickets by itself, and where findings come from.
        The findings are under Security.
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

/** What a save came to, in the person's words. */
function savedWords(answer: SecuritySettingsData): string {
  const { schedule, onPull } = answer.when;
  const pull = onPull ? ", and on each pull request Autopilot opens" : "";
  const own = answer.each.length === 0 ? "" : ` ${plural(answer.each.length, "repository has its own setting", "repositories have their own")}.`;
  const tickets = answer.autoTicket.on ? " New critical and high findings get a ticket by themselves." : "";
  return `Saved. Repositories are scanned ${scheduleWords(schedule)}${pull}.${own}${tickets}`;
}

/**
 * Settings' Security tab: when scans run (always on demand; on a schedule; on each pull request
 * Autopilot opens), for all repositories or one differently; the rule that makes tickets for
 * critical and high findings by itself, off at first; and the sources, each on or off.
 */
export function SecuritySettings() {
  const { data, at, loading, error, reload } = useResource(SECURITY_SETTINGS_KEY, getSecuritySettings);
  const cache = useResourceCache();
  // What a save here answered, until a newer read says so too.
  const [saved, setSaved] = useState<{ data: SecuritySettingsData; at: number } | null>(null);
  const [done, setDone] = useState<string | null>(null);

  if (data !== null && isNotThere(data)) {
    return (
      <div className="settings__section">
        <NotThereYet />
      </div>
    );
  }
  const shown = saved !== null && (at === null || at <= saved.at) ? saved.data : data;

  if (shown === null) {
    return (
      <div className="settings__section">
        <Intro at={null} failed={error !== null} loading={loading} reload={reload} />
        {error === null ? (
          <div className="sec-settings__card" aria-busy="true" aria-label="Reading the settings">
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
                detail={`Security's settings could not be read. ${error}`}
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

  return (
    <div className="settings__section">
      <Intro at={shown.generatedAt} failed={error !== null} loading={loading} reload={reload} />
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
      {/* A save, here or by another person, starts the form again from what is kept now. */}
      <SettingsForm
        key={`${shown.changedAt ?? ""} ${JSON.stringify(requestOf(shown, draftOf(shown)))}`}
        kept={shown}
        done={done}
        onEdit={() => setDone(null)}
        onSaved={(answer) => {
          const now = Date.now();
          setSaved({ data: answer, at: now });
          setDone(savedWords(answer));
          cache?.put(SECURITY_SETTINGS_KEY, answer, now);
        }}
      />
    </div>
  );
}
