import { Fragment, useId, useMemo, useState, type ReactNode } from "react";
import { failureWords, useResource } from "../../api/resource";
import type { FeatureDetail, FeatureFiles, FixExplanation, PullExplanation } from "../../api/types";
import { Button } from "../../components/Button";
import { Card } from "../../components/Card";
import { SparkIcon } from "../../components/icons";
import { Notice } from "../../components/Notice";
import { StatusMark } from "../../components/StatusPill";
import { formatAgo } from "../../lib/format";
import { useNow } from "../../lib/hooks";
import { explainFix, filesKey, getFeatureFiles } from "../development/api";
import { shortName } from "../development/labels";
import { useShowFile } from "./FilesChanged";
import { readWords } from "./behind";
import { fileId } from "./files";
import "./explained.css";

const pullKey = (pull: { repo: string; number: number }) => `${pull.repo}#${pull.number}`.toLowerCase();

const without = (record: Readonly<Record<string, string>>, key: string) =>
  Object.fromEntries(Object.entries(record).filter(([name]) => name !== key));

/**
 * Why an explanation was not written, in words for the person at the screen. What Autopilot says
 * of itself in a plain sentence is shown as it is. A service's raw answer never is ("The control
 * function answered 502: {...}"): it becomes what could not be had.
 */
export function failedWords(error: string | null): string {
  const said = (error ?? "").trim();
  if (said === "") return "The explanation was not written.";
  if (!/\banswered \d{3}\b/i.test(said) && !/[{}]/.test(said)) return said;
  if (/github/i.test(said)) return "Claude could not get the pull request from GitHub.";
  if (/linear/i.test(said)) return "Claude could not get the ticket from Linear.";
  if (/^(The run did not explain its fix\. )?Claude Code\b/.test(said)) return "Claude Code stopped before it had explained the fix.";
  return "The explanation was not written: a service it needs gave an error.";
}

/** Each file of one pull request's diff in Files changed, by path: the id its diff has on the page. */
function fileIds(files: FeatureFiles | null, pull: PullExplanation["pull"]): ReadonlyMap<string, string> {
  const ids = new Map<string, string>();
  const p = files?.pulls.findIndex((each) => pullKey(each.pull) === pullKey(pull)) ?? -1;
  if (files && p >= 0) (files.pulls[p]!.changed ?? []).forEach((file, f) => ids.set(file.path, fileId(p, f)));
  return ids;
}

/** A path that breaks after a slash, on a narrow card, before it breaks inside a name. */
function PathText({ path }: { path: string }) {
  const parts = path.split("/");
  return parts.map((part, index) => (
    <Fragment key={index}>
      {part}
      {index < parts.length - 1 && (
        <>
          /<wbr />
        </>
      )}
    </Fragment>
  ));
}

/** When Autopilot tries once more, inside a sentence: "in about 12 min", "in a moment". */
function formatIn(iso: string, now: number): string {
  const left = Date.parse(iso) - now;
  if (Number.isNaN(left) || left < 60_000) return "in a moment";
  const minutes = Math.round(left / 60_000);
  return minutes < 60 ? `in about ${minutes} min` : `in about ${Math.round(minutes / 60)} h`;
}

/** Claude's words with their backticks taken out: nothing on the card renders them, and older explanations have many. */
export const plain = (text: string) => text.replace(/`/g, "");

/**
 * What Claude wrote: what the change does in one line, what was wrong before, what it does now,
 * a small picture of how it flows, what to check before merging, and each file, folded away; then
 * who wrote it from what. An older explanation has a paragraph on how it works in place of the
 * line, the list and the picture, and is shown so.
 */
function Explanation({
  explanation,
  current,
  ids,
  now,
  again,
}: {
  explanation: FixExplanation;
  /** It is of the pull request's head commit. */
  current: boolean;
  ids: ReadonlyMap<string, string>;
  now: number;
  /** Explain again, when it may be asked for afresh. */
  again: ReactNode;
}) {
  const showFile = useShowFile();
  const age = formatAgo(explanation.at, now);
  const summary = plain(explanation.summary ?? "").trim();
  const doesNow = (explanation.now ?? []).map(plain).filter((line) => line.trim() !== "");
  const flow = plain(explanation.flow ?? "").trim();
  const fix = summary === "" && doesNow.length === 0 ? plain(explanation.fix ?? "").trim() : "";
  const count = explanation.files.length;
  return (
    <div className="explained__body">
      {summary !== "" && (
        <div className="explained__part">
          <h4 className="explained__title">In one line</h4>
          <p className="feature-text explained__lead">{summary}</p>
        </div>
      )}
      <div className="explained__part">
        <h4 className="explained__title">Before</h4>
        <p className="feature-text">{plain(explanation.problem)}</p>
      </div>
      {doesNow.length > 0 && (
        <div className="explained__part">
          <h4 className="explained__title">What it does now</h4>
          <ul className="evidence__list">
            {doesNow.map((line, index) => (
              <li key={index}>{line}</li>
            ))}
          </ul>
        </div>
      )}
      {fix !== "" && (
        <div className="explained__part">
          <h4 className="explained__title">How it works</h4>
          <p className="feature-text">{fix}</p>
        </div>
      )}
      {flow !== "" && (
        <div className="explained__part">
          <h4 className="explained__title">How it flows</h4>
          <pre className="explained__flow">{flow}</pre>
        </div>
      )}
      {explanation.check.length > 0 && (
        <div className="explained__part">
          <h4 className="explained__title">Check before merging</h4>
          <ul className="evidence__list">
            {explanation.check.map((item, index) => (
              <li key={index}>{plain(item)}</li>
            ))}
          </ul>
        </div>
      )}
      {count > 0 && (
        <div className="explained__part">
          <h4 className="explained__title">By file</h4>
          <details className="explained__more">
            <summary>{count === 1 ? "1 file" : `${count} files`}</summary>
            <ul className="explained__files" role="list">
              {explanation.files.map((file) => {
                const id = ids.get(file.path);
                return (
                  <li key={file.path} className="explained__file">
                    {id !== undefined ? (
                      <a className="explained__path" href={`#${id}`} onClick={(event) => showFile(event, id)}>
                        <PathText path={file.path} />
                      </a>
                    ) : (
                      <span className="explained__path">
                        <PathText path={file.path} />
                      </span>
                    )}
                    <span>{plain(file.note)}</span>
                  </li>
                );
              })}
            </ul>
          </details>
        </div>
      )}
      <div className="explained__status">
        <p className="caption explained__by">
          <SparkIcon />
          <span>
            {`Written by Claude from commit ${explanation.headSha.slice(0, 7)}${age === "" ? "" : `, ${age}`}. `}
            {current ? "Check it against the diff below." : "That was before the pull request's latest commit."}
          </span>
        </p>
        {again}
      </div>
    </div>
  );
}

/** One pull request's part of the card: where its explanation stands, what can be done, and the explanation. */
function PullSection({
  entry,
  heading,
  canExplain,
  byRun,
  runAtWork,
  asking,
  refused,
  files,
  now,
  onAsk,
}: {
  entry: PullExplanation;
  /** The card has more than one pull request: each part is headed by its repository. */
  heading: boolean;
  canExplain: boolean;
  /** A run is at work on this pull request, and has yet to hand in its explanation of it. */
  byRun: boolean;
  /** A run is at work in its repository: it writes the explanation itself, so none is asked afresh. */
  runAtWork: boolean;
  /** A click on its button is on its way to the server. */
  asking: boolean;
  /** Why the last click started nothing, in words. Null when it did, or there was none. */
  refused: string | null;
  files: FeatureFiles | null;
  now: number;
  /** `again`: a person asks afresh for one already written of the head commit. */
  onAsk: (again: boolean) => void;
}) {
  const headingId = useId();
  const name = `${shortName(entry.pull.repo)} #${entry.pull.number}`;
  const { explanation } = entry;
  const current = explanation !== null && explanation.headSha === entry.headSha;
  const ids = useMemo(() => fileIds(files, entry.pull), [files, entry.pull]);
  const ask = (label: string, again = false) =>
    canExplain ? (
      <Button
        variant="secondary"
        size="compact"
        icon={<SparkIcon />}
        disabled={asking}
        onClick={() => onAsk(again)}
        aria-label={heading && !asking ? `${label}: ${name}` : undefined}
      >
        {asking ? "Starting" : label}
      </Button>
    ) : null;

  // Written before the pull request's latest commit: marked, never hidden.
  const before =
    explanation !== null && !current ? (
      <>
        <StatusMark tone="attention" label="Before the latest commit" />
        <span>{`Written from ${readWords({ sha: explanation.headSha, at: explanation.at }, now)}. The pull request has a newer commit since, which this may not describe.`}</span>
      </>
    ) : null;
  let status: ReactNode = null;
  if (entry.state === "explaining") {
    status = (
      <div className="explained__status" role="status">
        <StatusMark tone="primary" label="Being written" pulse />
        <span className="caption">Claude is reading the pull request and the code around it. It takes a few minutes, and shows here when it is written.</span>
      </div>
    );
  } else if (entry.state === "failed") {
    const retry = entry.retryAt ? formatIn(entry.retryAt, now) : null;
    status = (
      <div className="explained__status">
        <StatusMark tone="error" label="Not written" />
        <span>
          {`The explanation could not be written. ${failedWords(entry.error)}`}
          {retry !== null && ` Autopilot tries once more by itself ${retry}.`}
        </span>
        {ask("Try again")}
      </div>
    );
  } else if (byRun) {
    // The run writes it itself, just before it pushes: nothing to click meanwhile.
    status = (
      <div className="explained__status" role="status">
        {explanation === null ? <StatusMark tone="primary" label="Run at work" pulse /> : before}
        <span className="caption">
          {explanation === null
            ? "A run is at work on this pull request. It explains the fix itself, and that shows here as soon as the run hands it in."
            : "The run at work on it explains the fix again, and that shows here as soon as the run hands it in."}
        </span>
      </div>
    );
  } else if (explanation === null && entry.waits) {
    status = (
      <div className="explained__status" role="status">
        <StatusMark tone="neutral" label="Waiting" />
        <span>{entry.waits}</span>
        {ask("Explain the fix")}
      </div>
    );
  } else if (explanation === null) {
    status = (
      <div className="explained__status">
        <span>
          {!canExplain
            ? "Autopilot has nowhere to keep explanations yet."
            : entry.pull.state === "closed"
              ? "This pull request was closed without a merge. Claude can still explain what it changed, in plain words."
              : "Not written yet. Claude writes it once the page has been read again."}
        </span>
        {ask("Explain the fix")}
      </div>
    );
  } else if (!current) {
    status = (
      <div className="explained__status">
        {before}
        {ask("Explain again")}
      </div>
    );
  }
  // Written and current, on an open pull request: a person may still ask for it afresh, beside
  // who wrote it (an explanation written before they were made plain, say).
  const again =
    status === null && !runAtWork && entry.state === "ready" && entry.pull.state === "open" ? ask("Explain again", true) : null;

  const body = (
    <>
      {status}
      {refused !== null && entry.state !== "failed" && <Notice>{`Claude was not asked. ${refused}`}</Notice>}
      {explanation !== null && <Explanation explanation={explanation} current={current} ids={ids} now={now} again={again} />}
    </>
  );
  return heading ? (
    <section className="explained__pull" aria-labelledby={headingId}>
      <h3 className="explained__repo" id={headingId}>
        {name}
      </h3>
      {body}
    </section>
  ) : (
    <div className="explained__pull">{body}</div>
  );
}

/**
 * The fix, explained: Claude's account of each of the ticket's pull requests, under Repositories
 * and before Files changed, so it is read before the diff. It comes with the page's own read
 * (FeatureDetail.explanations), and that read is what starts the explanation of a pull request
 * that has none: the card shows it being written, and the text once the task hands it in and
 * the page reads again (the change stamp says when). The card asks for nothing by itself. A
 * coding run writes the explanation of its own pull request: while such a run is at work and has
 * yet to hand it in, the card says so and offers nothing to click. A person presses for the
 * rest: Try again after one that could not be written, Explain again. Shown once the ticket has
 * a pull request.
 */
export function FixExplained({ detail }: { detail: FeatureDetail }) {
  const heads = detail.repos.flatMap((row) => (row.pull ? [row.pull.headSha] : []));
  if (heads.length === 0) return null;
  // The repositories a coding run is at work in now.
  const atWork = [
    ...new Set(
      detail.runs.flatMap((run) => (run.kind === "code" && run.outcome === "running" && run.repo !== null ? [run.repo] : [])),
    ),
  ].sort();
  return <ExplainedCard detail={detail} heads={heads} atWork={atWork} />;
}

/**
 * A run at work in the pull request's repository has yet to hand in the explanation of its head
 * commit. Only an open pull request is a run's: one that is merged or closed is added to no more.
 */
const awaitsRun = (entry: PullExplanation, atWork: readonly string[]) =>
  atWork.includes(entry.repo) &&
  entry.pull.state === "open" &&
  entry.state !== "explaining" &&
  entry.state !== "failed" &&
  entry.explanation?.headSha !== entry.headSha;

function ExplainedCard({ detail, heads, atWork }: { detail: FeatureDetail; heads: string[]; atWork: string[] }) {
  const now = useNow();
  const ticketKey = detail.key;
  // The same request as Files changed's: the files' places on the page, for the links to them.
  const files = useResource(filesKey(ticketKey, heads), (signal) => getFeatureFiles(ticketKey, signal), {
    refreshMs: 0,
    freshMs: Number.POSITIVE_INFINITY,
  });
  // What the server answered a press, shown until the page's next read comes: the answered
  // press makes the page read everything again by itself.
  const [posted, setPosted] = useState<Readonly<Record<string, { seen: FeatureDetail; shown: PullExplanation }>>>({});
  const [asking, setAsking] = useState<ReadonlySet<string>>(new Set());
  const [refused, setRefused] = useState<Readonly<Record<string, string>>>({});

  const data = detail.explanations ?? null;
  const shown = (data?.pulls ?? []).map((entry) => {
    const mine = posted[pullKey(entry.pull)];
    return mine !== undefined && mine.seen === detail ? mine.shown : entry;
  });

  const ask = (entry: PullExplanation, again: boolean) => {
    const key = pullKey(entry.pull);
    const seen = detail;
    setAsking((was) => new Set(was).add(key));
    setRefused((was) => without(was, key));
    explainFix(ticketKey, entry.pull.repo, entry.pull.number, { again })
      .then(
        (answer) => setPosted((was) => ({ ...was, [key]: { seen, shown: answer } })),
        (cause: unknown) => setRefused((was) => ({ ...was, [key]: failureWords(cause) })),
      )
      .finally(() =>
        setAsking((was) => {
          const next = new Set(was);
          next.delete(key);
          return next;
        }),
      );
  };

  // Left out by an older API: nothing to show. Null: the page could not read them just now.
  if (detail.explanations === undefined) return null;
  if (data === null) {
    return (
      <Card title="The fix, explained">
        <Notice>The explanations could not be read just now. They show again when the page is next read.</Notice>
      </Card>
    );
  }
  return (
    <Card title="The fix, explained">
      <div className="explained">
        {shown.length === 0 ? (
          <p className="caption">GitHub has none of the ticket's pull requests to explain.</p>
        ) : (
          shown.map((entry) => {
            const key = pullKey(entry.pull);
            return (
              <PullSection
                key={key}
                entry={entry}
                heading={shown.length > 1}
                canExplain={data.canExplain}
                byRun={awaitsRun(entry, atWork)}
                runAtWork={atWork.includes(entry.repo)}
                asking={asking.has(key)}
                refused={refused[key] ?? null}
                files={files.data}
                now={now}
                onAsk={(again) => ask(entry, again)}
              />
            );
          })
        )}
      </div>
    </Card>
  );
}
