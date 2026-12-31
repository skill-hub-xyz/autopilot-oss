import { useId, useState } from "react";
import { SignedOutError } from "../../api/client";
import { failureWords, useResource, useResourceCache } from "../../api/resource";
import type { RunAutoData, RunAutoSwitch, SaveRunAutoRequest } from "../../api/types";
import { Button } from "../../components/Button";
import { Notice } from "../../components/Notice";
import { formatAgo } from "../../lib/format";
import { useNow } from "../../lib/hooks";
import { useShell } from "../../shell/useShell";
import { RUN_AUTO_KEY, getRunAuto, saveRunAuto } from "./api";

type Name = keyof SaveRunAutoRequest;

/** Each switch: its name, and the one line that says what it does and when a person is still asked. */
export const RUN_AUTO_WORDS: Readonly<Record<Name, { label: string; hint: string; on: string; off: string }>> = {
  approvePlans: {
    label: "Approve plans automatically",
    hint: "A plan is approved as soon as Codex has reviewed it, without waiting for a person. Codex's last notes go to Claude with the approval. A plan Codex could not review still waits for you.",
    on: "Saved. From the next plan of every run, a plan Codex has reviewed is approved without waiting.",
    off: "Saved. From the next plan of every run, each plan waits for a person's OK.",
  },
  takeRecommended: {
    label: "Take Claude's recommended answers",
    hint: "When Claude asks a question and recommends an answer, Autopilot takes that answer without waiting. A question with no recommendation still waits for you.",
    on: "Saved. From the next question of every run, Claude's recommended answers are taken without waiting.",
    off: "Saved. From the next question of every run, each question waits for a person.",
  },
  autoMerge: {
    label: "Merge automatically",
    hint: "A ticket's pull requests are merged once Codex has approved the code, every check has passed and GitHub's merge rules are met, in the name of the person the run is for. Only pull requests Codex approves from now on: one already waiting stays for a person. A failed check, changes Codex asked for, a conflict or a review GitHub still needs wait for you.",
    on: "Saved. A pull request Codex approves from now on is merged within a minute once it is ready by every count.",
    off: "Saved. From the next minute, nothing more is merged without a person.",
  },
};

/** The switches, in the order they show. */
const NAMES = ["approvePlans", "takeRecommended", "autoMerge"] as const;

/** A switch an older API leaves out: off, changed by nobody. */
const OFF: RunAutoSwitch = { on: false, changedBy: null, changedAt: null };

/**
 * Settings, Runs' three switches that let Autopilot act by itself, all off by default: approve a
 * plan once Codex has reviewed it, take Claude's recommended answers, and merge a ticket's pull
 * requests once they are ready by a strict rule. Each saves the moment it is turned; the first two
 * hold from the next ask of every run, the third from the next minute's look.
 */
export function RunAuto() {
  const { data, at, error, reload } = useResource(RUN_AUTO_KEY, getRunAuto);
  const shell = useShell();
  const cache = useResourceCache();
  const now = useNow();
  const ids = useId();
  // What a save here answered, until a newer read says so too.
  const [saved, setSaved] = useState<{ data: RunAutoData; at: number } | null>(null);
  const [busy, setBusy] = useState<Name | null>(null);
  const [done, setDone] = useState<string | null>(null);
  const [failed, setFailed] = useState<string | null>(null);
  const shown = saved !== null && (at === null || at < saved.at) ? saved.data : data;

  async function turn(name: Name, on: boolean) {
    if (busy !== null || shown === null || !shown.canSave) return;
    setBusy(name);
    setDone(null);
    setFailed(null);
    try {
      const answer = await saveRunAuto({ [name]: on });
      const when = Date.now();
      setSaved({ data: answer, at: when });
      setDone(RUN_AUTO_WORDS[name][(answer[name] ?? OFF).on ? "on" : "off"]);
      cache?.put(RUN_AUTO_KEY, answer, when);
      // The Send sheet and the run page say what happens next by these, at once.
      if (shell.data) {
        cache?.put(
          "/api/shell",
          {
            ...shell.data,
            runAuto: { approvePlans: answer.approvePlans.on, takeRecommended: answer.takeRecommended.on, autoMerge: (answer.autoMerge ?? OFF).on },
          },
          when,
        );
      }
    } catch (cause) {
      if (cause instanceof SignedOutError) return;
      setFailed(failureWords(cause));
    } finally {
      setBusy(null);
    }
  }

  return (
    <section className="runs-form" aria-labelledby={`${ids}-title`} aria-busy={shown === null && error === null ? true : undefined}>
      <h2 className="runs-form__title" id={`${ids}-title`}>
        Automatic
      </h2>
      {shown === null ? (
        error === null ? (
          <>
            <span className="skeleton" aria-hidden="true" />
            <span className="skeleton" aria-hidden="true" />
          </>
        ) : (
          <Notice
            action={
              <Button variant="tertiary" size="compact" onClick={reload}>
                Retry
              </Button>
            }
          >
            {`The switches could not be read. ${error} Each stays as it is kept: nothing changes for a run.`}
          </Notice>
        )
      ) : (
        <>
          {done !== null && (
            <p className="runs-form__done" role="status">
              {done}
            </p>
          )}
          {error !== null && (
            <Notice
              action={
                <Button variant="tertiary" size="compact" onClick={reload}>
                  Retry
                </Button>
              }
            >
              The request failed. {error} Showing the switches as they were read.
            </Notice>
          )}
          {NAMES.map((name) => (
            <OneSwitch
              key={name}
              id={`${ids}-${name}`}
              name={name}
              kept={shown[name] ?? OFF}
              busy={busy === name}
              disabled={busy !== null || !shown.canSave}
              now={now}
              onTurn={(on) => void turn(name, on)}
            />
          ))}
          {!shown.canSave && (
            <p className="runs-form__error" role="alert">
              The switches cannot be saved yet: Autopilot has no bucket to keep them in. Every plan, question and merge waits
              for a person.
            </p>
          )}
          {failed !== null && (
            <p className="runs-form__error" role="alert">
              {failed}
            </p>
          )}
          <p className="caption">
            A change holds from the next plan or question of every run, runs going now included, and from the next minute for
            merges. One already waiting stays for a person. Merge on a ticket's page always works too.
          </p>
        </>
      )}
    </section>
  );
}

function OneSwitch({
  id,
  name,
  kept,
  busy,
  disabled,
  now,
  onTurn,
}: {
  id: string;
  name: Name;
  kept: RunAutoSwitch;
  busy: boolean;
  disabled: boolean;
  now: number;
  onTurn(on: boolean): void;
}) {
  const words = RUN_AUTO_WORDS[name];
  const state = busy ? "Saving" : kept.on ? "On" : "Off by default";
  return (
    <div className="field">
      <label className="choice">
        <input
          type="checkbox"
          role="switch"
          aria-describedby={`${id}-hint`}
          checked={kept.on}
          disabled={disabled}
          onChange={(event) => onTurn(event.target.checked)}
        />
        <span className="runs-switch__words">
          <span>{words.label}</span>
          <span className="choice__note">{state}</span>
        </span>
      </label>
      <span className="field__hint" id={`${id}-hint`}>
        {words.hint}
        {kept.changedBy !== null && kept.changedAt !== null && ` Last changed by ${kept.changedBy} ${formatAgo(kept.changedAt, now)}.`}
      </span>
    </div>
  );
}
