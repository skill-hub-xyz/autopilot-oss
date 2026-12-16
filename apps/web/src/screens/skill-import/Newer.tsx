import { NEWER_SAID, type ChangeView, type DiffLine, type FileChange, type NewerVersionData } from "@autopilot/core/screens";
import { useEffect, useId, useRef, useState } from "react";
import { SignedOutError } from "../../api/client";
import { failureWords, useResource } from "../../api/resource";
import { Button } from "../../components/Button";
import { PageHeader } from "../../components/PageHeader";
import { AlertIcon } from "../../components/icons";
import { Link, type Params } from "../../lib/router";
import { ReadingCard } from "./Reading";
import { askChange, getNewer, moveNewer, newerPath, readNewer } from "./api";
import { AuthorOnly, SourceText, dayOf, shortCommit } from "./parts";
import "../feature/files.css";

/**
 * A newer version of an imported skill (docs/design/README.md, "A newer version"): the two
 * versions, what changed file by file, Codex's reading of the new one with what changed in what
 * it tells the agent, and the one control, Move to this version. Nothing moves by itself.
 *
 * Opening the page is what reads the newer version: when the server has not read it yet, the page
 * asks it to, once. Everything from the skill is shown as text, never as markup or a link.
 */

export const newerPagePath = (name: string) => `/settings/skills/imported/${encodeURIComponent(name)}/newer`;
const keptPagePath = (name: string) => `/settings/skills/imported/${encodeURIComponent(name)}`;

export function NewerVersionPage({ params }: { params: Params }) {
  const name = params.name ?? "";
  const newer = useResource(newerPath(name), (signal) => getNewer(name, signal));
  const data = newer.data;
  const [opening, setOpening] = useState<string | null>(null);
  const [openError, setOpenError] = useState<string | null>(null);
  const [moved, setMoved] = useState<{ from: string; to: string } | null>(null);
  const asked = useRef<string | null>(null);

  async function open(commit: string) {
    asked.current = commit;
    setOpening(commit);
    setOpenError(null);
    try {
      await readNewer(name);
    } catch (cause) {
      if (cause instanceof SignedOutError) return;
      setOpenError(failureWords(cause));
    }
    setOpening(null);
  }

  // The page opened on a version the server has not read: it reads it, once for that commit.
  const unread = data?.state === "unread" && data.to !== null ? data.to.commit : null;
  useEffect(() => {
    if (unread !== null && asked.current !== unread) void open(unread);
    // `open` is this render's; the commit decides.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [unread]);

  return (
    <>
      <PageHeader title={`${name}: a newer version`} />
      <div className="skill-import">
        <Link className="skill-import__back text-link" href={keptPagePath(name)}>
          <span aria-hidden="true">← </span>
          {name}
        </Link>
        {newer.error !== null && data === null && (
          <p className="runs-form__error" role="alert">
            {newer.error}
          </p>
        )}
        {data === null && newer.error === null && (
          <div className="skills-card" aria-busy="true" aria-label="Reading the newer version">
            <span className="skeleton" aria-hidden="true" />
            <span className="skeleton" aria-hidden="true" />
          </div>
        )}
        {moved !== null ? (
          <section className="skills-card">
            <p className="runs-form__done" role="status">
              Moved to {shortCommit(moved.to)}. Every run started from now uses it. Runs under way keep {shortCommit(moved.from)}.
            </p>
            <Link className="text-link" href={keptPagePath(name)}>
              See {name}
            </Link>
          </section>
        ) : (
          data !== null && (
            <Body
              data={data}
              opening={opening !== null}
              openError={openError}
              onOpen={() => data.to !== null && open(data.to.commit)}
              onMoved={(to) => setMoved({ from: data.from.commit, to })}
            />
          )
        )}
      </div>
    </>
  );
}

function Body({ data, opening, openError, onOpen, onMoved }: { data: NewerVersionData; opening: boolean; openError: string | null; onOpen(): void; onMoved(to: string): void }) {
  if (data.state === "none") {
    return (
      <section className="skills-card">
        <p>{NEWER_SAID.none}</p>
        <p className="caption">{NEWER_SAID.never(data.from.commit)}</p>
      </section>
    );
  }
  return (
    <div className="skill-import__layout">
      <div className="skill-import__side">
        <Versions data={data} />
        {data.state === "unread" && (
          <section className="skills-card" aria-label="Reading the newer version">
            {openError === null ? (
              <p className="caption" role="status" aria-busy={opening || undefined}>
                Reading the newer version from GitHub… This page fills in by itself.
              </p>
            ) : (
              <>
                <p className="runs-form__error" role="alert">
                  {openError}
                </p>
                <div className="runs-form__actions">
                  <Button variant="secondary" size="compact" disabled={opening} onClick={onOpen}>
                    {opening ? "Reading" : "Try again"}
                  </Button>
                </div>
              </>
            )}
          </section>
        )}
        {data.state === "same" && (
          <section className="skills-card">
            <p role="status">{NEWER_SAID.same}</p>
          </section>
        )}
        {data.state === "refused" && (
          <section className="skills-card" aria-label="It cannot be moved to">
            <div className="skill-import__verdict" data-outside role="status">
              <AlertIcon />
              <p>{data.refused}</p>
            </div>
            <p className="caption">{NEWER_SAID.youKeep(data.from.commit)}</p>
          </section>
        )}
        {data.state === "read" && data.copy !== null && (
          <>
            <ReadingCard view={data.reading ?? undefined} copy={data.copy} failedNote="A newer version is moved to only once Codex has read it." title="Codex's reading of the new version" instead={<ChangeLines view={data.change} from={data.from.copy} to={data.copy} />} />
            <Move data={data} copy={data.copy} onMoved={onMoved} />
          </>
        )}
      </div>
      {data.comparison !== null && (
        <div className="skill-import__main">
          <WhatChanged data={data} />
        </div>
      )}
    </div>
  );
}

function Versions({ data }: { data: NewerVersionData }) {
  const ids = useId();
  return (
    <section className="skills-card" aria-labelledby={`${ids}-versions`}>
      <h2 className="runs-form__title" id={`${ids}-versions`}>
        Versions
      </h2>
      <dl className="skill-import__facts">
        <dt>You have</dt>
        <dd>
          <code>{shortCommit(data.from.commit)}</code>, {dayOf(data.from.at)}
        </dd>
        {data.to !== null && (
          <>
            <dt>The source has</dt>
            <dd>
              <code>{shortCommit(data.to.commit)}</code>, {dayOf(data.to.at)}
            </dd>
          </>
        )}
        <dt>From</dt>
        <dd>
          <SourceText source={data.source} />
        </dd>
      </dl>
      <p className="caption">{NEWER_SAID.never(data.from.commit)}</p>
    </section>
  );
}

/** "What changed in what it tells the agent": a few lines Codex wrote once for this pair of versions. */
function ChangeLines({ view, from, to }: { view: ChangeView | null; from: string; to: string }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const state = view ?? { state: "none" as const };

  async function ask() {
    if (busy) return;
    setBusy(true);
    setError(null);
    try {
      await askChange(from, to);
    } catch (cause) {
      if (cause instanceof SignedOutError) return;
      setError(failureWords(cause));
    }
    setBusy(false);
  }

  return (
    <>
      <h3 className="skill-import__sub">What changed in what it tells the agent</h3>
      {state.state === "kept" && (
        <ul className="skill-import__does">
          {state.lines.map((line, index) => (
            <li key={index}>{line}</li>
          ))}
        </ul>
      )}
      {state.state === "reading" && (
        <p className="caption" role="status" aria-busy="true">
          Codex is writing what changed… This page fills in by itself.
        </p>
      )}
      {(state.state === "failed" || state.state === "none") && (
        <>
          <p className={state.state === "failed" ? "skill-import__warn" : "caption"}>{state.state === "failed" ? state.why : "Codex has not said what changed yet."}</p>
          <div className="runs-form__actions">
            <Button variant="secondary" size="compact" disabled={busy} onClick={ask}>
              {busy ? "Asking what changed" : "Ask Codex what changed"}
            </Button>
          </div>
        </>
      )}
      {error !== null && (
        <p className="runs-form__error" role="alert">
          {error}
        </p>
      )}
    </>
  );
}

/** The one control. It needs the new copy's reading kept, as Add does; what the reading says never disables it. */
function Move({ data, copy, onMoved }: { data: NewerVersionData; copy: string; onMoved(to: string): void }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const reading = data.reading?.state;

  async function move() {
    if (busy || data.to === null) return;
    setBusy(true);
    setError(null);
    try {
      await moveNewer(data.name, copy);
      onMoved(data.to.commit);
      return;
    } catch (cause) {
      if (cause instanceof SignedOutError) return;
      setError(failureWords(cause));
    }
    setBusy(false);
  }

  return (
    <section className="skills-card" aria-label="Your decision">
      <AuthorOnly />
      {reading !== "kept" ? (
        <p className="caption" role="status">
          {reading === "reading" ? "Move waits for Codex's reading of the new version." : "There is no moving before Codex has read the new version."}
        </p>
      ) : (
        <div className="runs-form__actions skill-import__actions">
          <Button variant="primary" disabled={busy} onClick={move}>
            {busy ? "Moving" : "Move to this version"}
          </Button>
          <span className="caption">{NEWER_SAID.runsKeep}</span>
        </div>
      )}
      {error !== null && (
        <p className="runs-form__error" role="alert">
          {error}
        </p>
      )}
    </section>
  );
}

function WhatChanged({ data }: { data: NewerVersionData }) {
  const ids = useId();
  const comparison = data.comparison!;
  const programs = [...comparison.programsAdded.map(NEWER_SAID.programAdded), ...comparison.programsChanged.map(NEWER_SAID.programChanged)];
  return (
    <section className="skills-card" aria-labelledby={`${ids}-changes`}>
      <h2 className="runs-form__title" id={`${ids}-changes`}>
        What changed
      </h2>
      {programs.length > 0 && (
        <div className="skill-import__verdict" data-outside role="status">
          <AlertIcon />
          <div className="skill-import__lines">
            {programs.map((line) => (
              <p key={line}>{line}</p>
            ))}
          </div>
        </div>
      )}
      <p className="caption">
        {data.to !== null && NEWER_SAID.filesChanged(comparison.files.length, data.from.commit, data.to.commit)}
        {programs.length === 0 && ` ${NEWER_SAID.noProgram}`}
      </p>
      {comparison.files.map((file) => (
        <Change key={file.path} file={file} />
      ))}
    </section>
  );
}

const STATUS_WORDS = { added: "Added", removed: "Removed", changed: "Changed" } as const;

function Change({ file }: { file: FileChange }) {
  const mode = file.status === "changed" && file.program !== file.wasProgram ? (file.program ? "Now a program the agent may run" : "No longer a program") : null;
  return (
    <div className="skill-import__change">
      <p className="skill-import__file">
        <code>{file.path}</code>
        <span className="caption">{STATUS_WORDS[file.status]}</span>
        {file.program && file.status !== "removed" && <span className="skill-import__program">A program the agent may run</span>}
        {mode !== null && !file.program && <span className="caption">{mode}</span>}
      </p>
      {file.left ? (
        <p className="caption">{NEWER_SAID.leftOut(file.bytes.from, file.bytes.to)}</p>
      ) : !file.text ? (
        <p className="caption">{NEWER_SAID.notText(file.bytes.from, file.bytes.to)}</p>
      ) : file.lines !== null ? (
        file.lines.length === 0 ? (
          <p className="caption">{mode ?? "No lines changed."}</p>
        ) : (
          <Lines path={file.path} lines={file.lines} />
        )
      ) : (
        <>
          <p className="caption">{NEWER_SAID.tooLarge}</p>
          <pre className="skill-import__text" tabIndex={0}>
            {file.whole}
          </pre>
        </>
      )}
    </div>
  );
}

function Lines({ path, lines }: { path: string; lines: readonly DiffLine[] }) {
  return (
    <div className="diff-scroll">
      <table className="diff-table">
        <caption className="visually-hidden">{`Changes to ${path}`}</caption>
        <tbody>
          {lines.map((line, index) =>
            line.kind === "gap" ? (
              <tr key={index} className="diff-hunk">
                <td className="diff-num" />
                <td className="diff-num" />
                <td className="diff-code">⋯</td>
              </tr>
            ) : (
              <tr key={index} className="diff-line" data-kind={line.kind === "same" ? "context" : line.kind}>
                <td className="diff-num">{line.old ?? ""}</td>
                <td className="diff-num">{line.new ?? ""}</td>
                <td className="diff-code">
                  <span className="diff-mark">{line.kind === "add" ? "+" : line.kind === "del" ? "−" : " "}</span>
                  {line.text}
                </td>
              </tr>
            ),
          )}
        </tbody>
      </table>
    </div>
  );
}
