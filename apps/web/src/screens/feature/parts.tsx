import { useEffect, useId, useRef, useState } from "react";
import type { FormEvent, ReactNode } from "react";
import { THREAD_POST_MAX, addTotals, reviewSentence } from "@autopilot/core/screens";
import { failureWords } from "../../api/resource";
import type { FeatureDetail, FeatureRepoRow, FeatureRun, GitHubNeed, GitHubNeeds, ThreadEntry } from "../../api/types";
import type { Tone } from "../../lib/labels";
import { Avatar } from "../../components/Avatar";
import { Button } from "../../components/Button";
import { Card } from "../../components/Card";
import { CountedText, tooLong } from "../../components/CountedText";
import { DataAge } from "../../components/DataAge";
import { DataTable } from "../../components/DataTable";
import type { Column } from "../../components/DataTable";
import { ExternalLink } from "../../components/ExternalLink";
import { SparkIcon } from "../../components/icons";
import { StatusMark } from "../../components/StatusPill";
import { formatAgo, plural } from "../../lib/format";
import { repoLabel } from "../../lib/labels";
import { checksMark, durationText, outcomeText, reviewText, shortName, stageMark, verdictMark } from "../development/labels";
import { useNow } from "../../lib/hooks";
import { LongText } from "../run/Session";
import { UsedParts, UsedTable } from "../run/Used";
import { codexBehind, readWords } from "./behind";
import { CodeReview } from "./CodeReview";
import { OpenedAs, UpdateBranch } from "./AsYou";
import { FILES_ANCHOR, jumpToFiles } from "./FilesChanged";

/** Feature detail's regions. */

const PREFIX: Record<string, string> = { backend: "[BE]", mobile: "[FE-RN]", web: "[FE-web]" };

function PullCell({ row }: { row: FeatureRepoRow }) {
  if (row.pull === null) {
    const mark = stageMark(row.stage);
    return <StatusMark tone={mark.tone} label={mark.label} />;
  }
  const state = row.pull.state === "open" ? (row.pull.draft ? "Draft" : "Open") : row.pull.state === "merged" ? "Merged" : "Closed";
  // Its files are on this page, in Files changed; the card there leads to GitHub.
  return (
    <span className="feature-stack">
      <a className="text-link" href={`#${FILES_ANCHOR}`} onClick={jumpToFiles}>
        {state} #{row.pull.number}
        {row.pull.files !== null && ` · ${plural(row.pull.files, "file")}`}
      </a>
      {row.pull.state === "merged" && row.autoMerged && <span className="caption">{autoMergedShort(row.autoMerged.as)}</span>}
      <code className="feature-branch">{row.pull.branch}</code>
      <EarlierPulls row={row} />
    </span>
  );
}

/**
 * The ticket's earlier pull requests in the repository: it was sent again after one was merged or
 * closed, and the run started afresh on a new branch. Each leads to GitHub.
 */
function EarlierPulls({ row }: { row: FeatureRepoRow }) {
  const earlier = row.earlier ?? [];
  if (earlier.length === 0) return null;
  return (
    <span className="caption">
      {"Before: "}
      {earlier.map((pull, index) => (
        <span key={pull.number}>
          {index > 0 && ", "}
          <ExternalLink href={pull.url}>{`${pull.state === "merged" ? "Merged" : pull.state === "closed" ? "Closed" : "Open"} #${pull.number}`}</ExternalLink>
        </span>
      ))}
    </span>
  );
}

function ChecksCell({ row }: { row: FeatureRepoRow }) {
  if (row.checks === null) return <span className="caption">{row.pull?.state === "merged" ? "Merged" : "Not known"}</span>;
  const stale = row.checksStale === true;
  const mark = checksMark(row.checks, stale);
  return (
    <span className="feature-stack">
      <StatusMark tone={mark.tone} label={mark.label} />
      {row.checksNote !== null && <span className="caption">{stale ? `Before: ${row.checksNote}` : row.checksNote}</span>}
    </span>
  );
}

function ReviewCell({ row }: { row: FeatureRepoRow }) {
  const codex = row.evidence?.codex ?? null;
  if (codex !== null) {
    const mark = verdictMark(codex.verdict);
    // Of an older commit than the pull request's head: said under it.
    return codexBehind(row) === null ? (
      <StatusMark tone={mark.tone} label={mark.label} />
    ) : (
      <span className="feature-stack">
        <StatusMark tone={mark.tone} label={mark.label} />
        <span className="caption">Before the latest commit</span>
      </span>
    );
  }
  if (row.review === null) return <span className="caption">Not yet</span>;
  const mark = reviewText(row.review, row.reviewBy);
  return <StatusMark tone={mark.tone} label={mark.label} />;
}

function repoColumns(detail: FeatureDetail): Column<FeatureRepoRow>[] {
  return [
    {
      key: "repo",
      header: "Repository",
      cell: (row) => <span className="feature-strong">{row.pull ? shortName(row.pull.repo) : repoLabel(row.repo)}</span>,
    },
    {
      key: "ticket",
      header: "Ticket",
      cell: (row) => (
        <ExternalLink href={detail.url}>
          {detail.key} {PREFIX[row.repo] ?? ""}
        </ExternalLink>
      ),
    },
    { key: "pull", header: "Pull request", width: "fill", cell: (row) => <PullCell row={row} /> },
    { key: "checks", header: "Checks", cell: (row) => <ChecksCell row={row} /> },
    { key: "codex", header: "Codex review", cell: (row) => <ReviewCell row={row} /> },
    {
      key: "production",
      header: "Production",
      cell: (row) => <span className="feature-wrap">{row.deploy ?? <span className="caption">Not known</span>}</span>,
    },
  ];
}

/** The older of two times, as ISO 8601. Null when neither is known. */
const older = (a: string | null, b: string | null) =>
  a === null ? b : b === null ? a : Date.parse(a) <= Date.parse(b) ? a : b;

/** How old a region's data is: the oldest read behind it, as the server says. */
const Age = ({ at }: { at: string | null }) => (
  <p className="caption">
    <DataAge at={at} />
  </p>
);

/** One row per repository: the ticket, the pull request, its checks, Codex's review, production. */
export function Repositories({ detail }: { detail: FeatureDetail }) {
  // GitHub's pull requests, and Repo readiness for how each deploys.
  const at = older(detail.ages.github, detail.ages.readiness) ?? detail.ages.linear;
  return (
    <Card title="Repositories" end={<Age at={at} />}>
      <div className="feature-table">
        <DataTable
          caption="Repositories"
          columns={repoColumns(detail)}
          rows={detail.repos}
          rowKey={(row) => row.repo}
          emptyLine="Autopilot has not said which repositories this feature needs yet."
        />
      </div>
    </Card>
  );
}

const NEED_TONE: Record<GitHubNeed["state"], Tone> = { met: "success", missing: "attention", unknown: "neutral" };

/**
 * What GitHub's merge rules need of an open pull request: each as met or missing, with who it
 * waits on. A branch without rules is one quiet line, and the merge is as it always was.
 */
export function GitHubNeedsPart({ github }: { github: GitHubNeeds }) {
  return (
    <div className="evidence__part">
      <h4 className="evidence__title">What GitHub needs</h4>
      {github.needs.length === 0 || github.rules !== "some" ? (
        <p className="caption">{github.rules === "unknown" ? "GitHub's merge rules could not be read just now." : "No merge rules on GitHub"}</p>
      ) : null}
      {github.needs.length > 0 && (
        <ul className="evidence__checks evidence__needs" role="list">
          {github.needs.map((need) => (
            <li key={`${need.kind}:${need.text}`} className="evidence__check">
              <StatusMark tone={NEED_TONE[need.state]} label={need.text} />
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

/** What a person needs before merging: what changed, the tests, the screens, Codex's word, what is not done. */
export function Evidence({ detail }: { detail: FeatureDetail }) {
  const now = useNow();
  const rows = detail.repos.filter((row) => row.evidence !== null);
  return (
    <Card title="Evidence" end={rows.length > 0 ? <Age at={detail.ages.github} /> : undefined}>
      {rows.length === 0 ? (
        <p className="caption">The evidence shows here once a pull request is open.</p>
      ) : (
        rows.map((row) => {
          const evidence = row.evidence!;
          const name = row.pull ? shortName(row.pull.repo) : repoLabel(row.repo);
          return (
            <section key={row.repo} className="evidence" aria-label={`Evidence for ${name}`}>
              {rows.length > 1 && <h3 className="evidence__repo">{name}</h3>}
              <OpenedAs row={row} />
              {row.pull?.state === "open" && row.github && <GitHubNeedsPart github={row.github} />}
              {/* Steering, the ticket's person's: a reviewer reads the page with none of it. */}
              {row.pull?.state === "open" && detail.viewer !== "reviewer" && <UpdateBranch ticketKey={detail.key} row={row} />}
              <div className="evidence__part">
                <h4 className="evidence__title">What changed</h4>
                <p className="feature-text">{evidence.summary ?? "The pull request does not say."}</p>
                {row.pull && row.pull.additions !== null && row.pull.deletions !== null && (
                  <p className="caption">
                    {row.pull.files !== null && `${plural(row.pull.files, "file")} · `}+{row.pull.additions} −{row.pull.deletions}
                  </p>
                )}
              </div>
              <div className="evidence__part">
                <h4 className="evidence__title">Tests</h4>
                {evidence.ran !== null && <p className="feature-text">{evidence.ran}</p>}
                {evidence.checksStale === true && (
                  <p className="caption">GitHub did not give the checks just now. What it gave before may have changed.</p>
                )}
                {evidence.checks.length === 0 ? (
                  evidence.checksStale !== true && <p className="caption">No checks ran on the pull request.</p>
                ) : (
                  <ul className="evidence__checks" role="list">
                    {evidence.checks.map((check) => {
                      const mark = checksMark(check.state, evidence.checksStale === true);
                      return (
                        <li key={check.name} className="evidence__check">
                          <StatusMark tone={mark.tone} label={mark.label} />
                          <ExternalLink href={check.url}>{check.name}</ExternalLink>
                        </li>
                      );
                    })}
                  </ul>
                )}
              </div>
              {evidence.screens.length > 0 && (
                <div className="evidence__part">
                  <h4 className="evidence__title">Screens</h4>
                  <ul className="evidence__screens" role="list">
                    {evidence.screens.map((screen) => (
                      <li key={screen.url}>
                        <ExternalLink href={screen.url}>{screen.label}</ExternalLink>
                      </li>
                    ))}
                  </ul>
                </div>
              )}
              <div className="evidence__part evidence__codex">
                <h4 className="evidence__title">Codex</h4>
                {evidence.codex === null ? (
                  <p className="caption">Codex has not reviewed this pull request.</p>
                ) : (
                  <>
                    <StatusMark tone={verdictMark(evidence.codex.verdict).tone} label={verdictMark(evidence.codex.verdict).label} />
                    {codexBehind(row) !== null && (
                      <p className="evidence__behind">
                        <StatusMark tone="attention" label="Before the latest commit" />
                        <span className="caption">{`Codex reviewed ${readWords(codexBehind(row)!, now)}. The pull request has a newer commit since, which it did not read.`}</span>
                      </p>
                    )}
                    {evidence.codex.text !== null && <p className="feature-text">{evidence.codex.text}</p>}
                  </>
                )}
              </div>
              <CodeReview row={row} />
              <div className="evidence__part">
                <h4 className="evidence__title">Not done</h4>
                {evidence.notDone.length === 0 ? (
                  <p className="caption">Nothing is listed as not done.</p>
                ) : (
                  <ul className="evidence__list">
                    {evidence.notDone.map((item) => (
                      <li key={item}>{item}</li>
                    ))}
                  </ul>
                )}
              </div>
            </section>
          );
        })
      )}
    </Card>
  );
}

/** A part Autopilot merged by itself, in a few words: in whose name. Nobody pressed Merge. */
export const autoMergedShort = (as: string | null) => `Merged by Autopilot, ${as === null ? "as its GitHub App" : `in ${as}'s name`}`;

function heading(entry: ThreadEntry): string {
  const name = entry.who.kind === "agent" ? "Claude" : entry.who.name;
  switch (entry.kind) {
    case "merged":
      // Settings, Runs' "Merge automatically": Autopilot, not Claude, and nobody pressed.
      return entry.merged ? `Autopilot merged ${shortName(entry.merged.repo)} #${entry.merged.number}` : "Autopilot merged it";
    case "question":
      return "Claude asked";
    case "plan":
      return "Repositories picked";
    case "answer":
      return `${name} answered`;
    case "changes":
      return `${name} asked for changes`;
    case "retry":
      return `${name} had Autopilot try again`;
    case "start_over":
      return `${name} started the ticket over`;
    case "review": {
      // A review on GitHub, made here or there alike: what it says, on which pull request and commit.
      const review = entry.review;
      if (!review) return `${name} reviewed`;
      const where = `${shortName(review.repo)} #${review.number}${review.commit ? ` at ${review.commit.slice(0, 7)}` : ""}`;
      return `${reviewSentence(name, review.state)} · ${where}`;
    }
    default:
      return `${name} commented`;
  }
}

/** A new key for a post. */
export function newPostKey(): string {
  const random = globalThis.crypto?.randomUUID?.();
  return random ?? `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 12)}`;
}

/**
 * A form that posts words to the ticket: an answer, the changes asked for, or what Claude should
 * know as a ticket that stopped is tried again. Each post has a key of its own, kept while the
 * same words are sent again after a failure: the server then writes nothing twice. New words,
 * or a post that got there, take a new key. An optional form may be sent with no words.
 */
export function PostForm({
  label,
  button,
  hint,
  onPost,
  onCancel,
  optional = false,
  subject = "",
  before,
  beside,
  waits = false,
  onWords,
}: {
  label: string;
  button: string;
  /** The line under the box: what the press does, told the words as they stand. */
  hint: string | ((text: string) => string);
  onPost: (text: string, key: string) => Promise<void>;
  onCancel?: () => void;
  optional?: boolean;
  /** What goes with the words, as a string: the same words with another subject are another post. */
  subject?: string;
  /** What stands above the box, told whether the post is on its way. */
  before?: (busy: boolean) => ReactNode;
  /** What stands beside the button, after it: another press on the same ticket, or why it is not offered. */
  beside?: ReactNode;
  /** Another press beside it has its confirm open: the button waits. */
  waits?: boolean;
  /** Told whether the box holds words, for a press beside it that sends none. Stable, as a state setter is. */
  onWords?: (has: boolean) => void;
}) {
  const fieldId = useId();
  const hintId = useId();
  const [text, setText] = useState("");
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState<string | null>(null);
  const post = useRef<{ key: string; text: string; subject: string } | null>(null);
  const trimmed = text.trim();
  const has = trimmed !== "";
  useEffect(() => {
    if (!onWords) return;
    onWords(has);
    return () => onWords(false);
  }, [has, onWords]);
  const submit = (event: FormEvent) => {
    event.preventDefault();
    if ((trimmed === "" && !optional) || busy || tooLong(trimmed, THREAD_POST_MAX)) return;
    if (post.current?.text !== trimmed || post.current.subject !== subject) post.current = { key: newPostKey(), text: trimmed, subject };
    setBusy(true);
    setFailed(null);
    onPost(trimmed, post.current.key).then(
      () => {
        post.current = null;
        setBusy(false);
        setText("");
      },
      (cause: unknown) => {
        setBusy(false);
        setFailed(failureWords(cause));
      },
    );
  };
  return (
    <form className="post-form" onSubmit={submit}>
      {before?.(busy)}
      <label className="post-form__label" htmlFor={fieldId}>
        {label}
      </label>
      <CountedText
        id={fieldId}
        className="post-form__text"
        rows={4}
        max={THREAD_POST_MAX}
        files
        value={text}
        aria-describedby={hintId}
        onText={setText}
      />
      <p id={hintId} className="caption">
        {typeof hint === "string" ? hint : hint(trimmed)}
      </p>
      {failed !== null && (
        <p className="post-form__failed" role="alert">
          Not sent. {failed}
        </p>
      )}
      <div className="post-form__actions">
        <Button type="submit" variant="primary" disabled={(trimmed === "" && !optional) || busy || waits || tooLong(trimmed, THREAD_POST_MAX)}>
          {busy ? "Sending" : button}
        </Button>
        {beside}
        {onCancel && (
          <Button variant="ghost" disabled={busy} onClick={onCancel}>
            Cancel
          </Button>
        )}
      </div>
    </form>
  );
}

/**
 * Claude's questions and plan, people's answers and comments, oldest first, as in Linear. The
 * answer to questions that wait is taken at the top of the page, not here.
 */
export function Thread({ detail, now }: { detail: FeatureDetail; now: number }) {
  return (
    <Card
      title="Thread"
      end={
        <p className="caption">
          Mirrored to Linear · <DataAge at={detail.ages.linear} />
        </p>
      }
    >
      {detail.thread.length === 0 ? (
        <p className="caption">Nothing has been said on this ticket yet.</p>
      ) : (
        <ol className="thread" role="list">
          {detail.thread.map((entry) => {
            const ago = formatAgo(entry.at, now);
            return (
              <li key={entry.id} className="thread__entry" data-kind={entry.kind}>
                <span className="thread__who">
                  {entry.who.kind === "agent" ? <SparkIcon /> : <Avatar name={entry.who.name} src={entry.who.avatarUrl} size="small" />}
                </span>
                <div className="thread__body">
                  <p className="thread__head">
                    {heading(entry)}
                    {ago !== "" && (
                      <>
                        {" · "}
                        <time className="caption" dateTime={entry.at}>
                          {ago}
                        </time>
                      </>
                    )}
                  </p>
                  {entry.text !== "" && <LongText className="feature-text" text={entry.text} />}
                  {entry.items.length > 0 &&
                    (entry.kind === "question" ? (
                      <ol className="thread__items">
                        {entry.items.map((item) => (
                          <li key={item}>{item}</li>
                        ))}
                      </ol>
                    ) : (
                      <ul className="thread__items">
                        {entry.items.map((item) => (
                          <li key={item}>{item}</li>
                        ))}
                      </ul>
                    ))}
                </div>
              </li>
            );
          })}
        </ol>
      )}
      {detail.longThread && <p className="caption">This ticket has more comments than Autopilot reads: answer in Linear.</p>}
    </Card>
  );
}

function runName(run: FeatureRun): string {
  if (run.kind === "plan") return "Repository check";
  return `${run.repo === null ? "Code" : repoLabel(run.repo)} · implement`;
}

/** Every run on the ticket, newest first, with how long it took and how it ended. */
export function Runs({
  runs,
  at,
  now,
  links,
}: {
  runs: FeatureRun[];
  /** When the notes they are read from were read. */
  at: string;
  now: number;
  /** Where to see more: the run page, Runners. */
  links?: ReactNode;
}) {
  // What the ticket's runs used, by company and model, from the runs that record it.
  const recorded = runs.filter((run) => run.usage);
  const total = addTotals(recorded.map((run) => run.usage));
  return (
    <Card title="Runs" end={<Age at={at} />}>
      {total !== null && (
        <p className="caption side-runs__used">
          {`Across ${recorded.length < runs.length ? `${recorded.length} of ${runs.length}` : recorded.length} ${runs.length === 1 ? "run" : "runs"}: `}
          <UsedParts total={total} />
        </p>
      )}
      {total !== null && <UsedTable total={total} />}
      {runs.length === 0 ? (
        <p className="caption">No run has started on this ticket yet.</p>
      ) : (
        <ul className="side-runs" role="list">
          {runs.map((run) => {
            const took = durationText(run.startedAt, run.endedAt, now);
            return (
              <li key={run.runId} className="side-runs__run">
                <span>{runName(run)}</span>
                <span className="caption">
                  {took !== "" && `${took} · `}
                  {outcomeText(run.outcome)}
                  {run.usage && (
                    <>
                      {" · "}
                      <UsedParts total={run.usage} short />
                    </>
                  )}
                </span>
                {run.why !== undefined && <span className="caption">{run.why}</span>}
              </li>
            );
          })}
        </ul>
      )}
      {links !== undefined && <p className="side-runs__links">{links}</p>}
    </Card>
  );
}
