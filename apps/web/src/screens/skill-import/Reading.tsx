import { REACH_WORDS, unreadWords, type ReadingView } from "@autopilot/core/screens";
import { useId, useState, type ReactNode } from "react";
import { SignedOutError } from "../../api/client";
import { failureWords } from "../../api/resource";
import { Button } from "../../components/Button";
import { AlertIcon, CheckIcon } from "../../components/icons";
import { askReading } from "./api";
import { dayOf } from "./parts";

/**
 * "Codex's reading": what Codex found when it read the skill, before a person adds it. Calm when
 * nothing reaches outside the repository; amber, with each way, when something does. Each way
 * shows the line itself from Autopilot's copy, never Codex's quote of it. Everything Codex wrote
 * is text, one line each. It informs: the person decides.
 */
export function ReadingCard({
  view,
  copy,
  added = false,
  title = "Codex's reading",
  instead,
  failedNote,
}: {
  view: ReadingView | undefined;
  copy: string;
  added?: boolean;
  title?: string;
  /** In place of what it tells the agent to do: a newer version's page says what changed in it instead. */
  instead?: ReactNode;
  /** Under a reading that could not be made: what it holds up, in place of Add's words. */
  failedNote?: string;
}) {
  const ids = useId();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const state = view ?? { state: "none" as const };

  async function ask() {
    if (busy) return;
    setBusy(true);
    setError(null);
    try {
      await askReading(copy);
    } catch (cause) {
      if (cause instanceof SignedOutError) return;
      setError(failureWords(cause));
    }
    setBusy(false);
  }

  return (
    <section className="skills-card" aria-labelledby={`${ids}-title`}>
      <h2 className="runs-form__title" id={`${ids}-title`}>
        {title}
      </h2>
      {state.state === "kept" && <Kept reading={state.reading} instead={instead} />}
      {state.state === "reading" && (
        <p className="skill-import__verdict" role="status" aria-busy="true">
          Codex is reading it… This page fills in by itself.
        </p>
      )}
      {state.state === "failed" && (
        <>
          <div className="skill-import__verdict" data-outside role="alert">
            <AlertIcon />
            <p>{state.why}</p>
          </div>
          <p className="caption">{failedNote ?? (added ? "It stays usable as it is." : "A skill is added only once Codex has read it.")}</p>
          <div className="runs-form__actions">
            <Button variant="secondary" size="compact" disabled={busy} onClick={ask}>
              {busy ? "Asking" : "Ask Codex again"}
            </Button>
          </div>
        </>
      )}
      {state.state === "none" && (
        <>
          <p className="caption">
            {added ? "Codex has not read this skill: it was added before Codex read skills. It stays usable as it is." : "Codex has not read this skill yet."}
          </p>
          <div className="runs-form__actions">
            <Button variant="secondary" size="compact" disabled={busy} onClick={ask}>
              {busy ? "Asking" : "Ask Codex to read it"}
            </Button>
          </div>
        </>
      )}
      {error !== null && (
        <p className="runs-form__error" role="alert">
          {error}
        </p>
      )}
      {state.state !== "kept" && instead}
    </section>
  );
}

function Kept({ reading, instead }: { reading: Extract<ReadingView, { state: "kept" }>["reading"]; instead?: ReactNode }) {
  const outside = reading.reaches.length > 0;
  const unread = unreadWords(reading.unread);
  return (
    <>
      <p className="caption">{readCount(reading.read.length, reading.read.length + reading.unread.length)}</p>
      <div className="skill-import__verdict" data-outside={outside || undefined} role="status">
        {outside ? <AlertIcon /> : <CheckIcon />}
        <p>
          {outside
            ? `This skill reaches outside the repository, in ${reading.reaches.length === 1 ? "one way" : `${reading.reaches.length} ways`}.`
            : "Codex found nothing in this skill that reaches outside the repository."}
        </p>
      </div>
      {outside && (
        <ul className="skill-import__reaches">
          {reading.reaches.map((reach, index) => (
            <li key={index}>
              <span className="caption skill-import__kind">{REACH_WORDS[reach.kind]}</span>
              <span>{reach.what}</span>
              {reach.places.map((place) => (
                <span key={`${place.file}:${place.line}`} className="skill-import__place">
                  <span className="caption">
                    {place.file}, line {place.line}
                  </span>
                  <code className="skill-import__quote">{place.text === "" ? " " : place.text}</code>
                </span>
              ))}
            </li>
          ))}
        </ul>
      )}
      {instead}
      {instead === undefined && reading.does.length > 0 && (
        <>
          <h3 className="skill-import__sub">What it tells the agent to do</h3>
          <ul className="skill-import__does">
            {reading.does.map((line, index) => (
              <li key={index}>{line}</li>
            ))}
          </ul>
        </>
      )}
      {unread !== null && <p className="skill-import__warn">{unread}</p>}
      <p className="caption">
        Read by {reading.by} on {dayOf(reading.at)}, never by the model that will follow the skill. Written once and kept with this version. It
        informs: you decide.
      </p>
    </>
  );
}

/** "Codex read all 4 of this skill's files, …" or "Codex read 4 of this skill's 5 files, …" */
export function readCount(read: number, all: number): string {
  const what = all === 1 ? (read === 1 ? "this skill's one file" : "none of this skill's one file") : read === all ? `all ${all} of this skill's files` : `${read} of this skill's ${all} files`;
  return `Codex read ${what}, and wrote what it found once.`;
}
