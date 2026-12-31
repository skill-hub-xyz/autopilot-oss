import { CLAUDE_EFFORTS, CLAUDE_EFFORT_NAMES, isClaudeEffort, isOfferedIn, type ModelsFrame } from "@autopilot/core/screens";
import { useId, type ReactNode } from "react";
import type { ConflictCheck, ConflictFile, ConflictFix, ConflictMerge, ConflictsClaude, PullConflict } from "../../api/types";
import { Button } from "../../components/Button";
import { Card } from "../../components/Card";
import { SparkIcon } from "../../components/icons";
import { Notice } from "../../components/Notice";
import { PillSelect } from "../../components/PillSelect";
import { StatusMark } from "../../components/StatusPill";
import { formatAgo } from "../../lib/format";
import { useNow } from "../../lib/hooks";
import { choiceNameIn, modelOptions, pickIn, useModels } from "../../lib/models";
import type { Tone } from "../../lib/labels";
import { Link, pathTo } from "../../lib/router";
import { PATHS, isReady } from "../../routes";
import { pullKey, pullName, type ConflictView, type Conflicts } from "./conflicts";
import "./conflicts.css";

const EFFORT_OPTIONS = CLAUDE_EFFORTS.map((effort) => ({ value: effort, label: CLAUDE_EFFORT_NAMES[effort] }));

/**
 * The model and effort a fix runs on: Sonnet 5.6 at high effort unless the person picks. The
 * models are the frame's (Settings, Models); an earlier model shows as the one that took its
 * place, and one no longer offered as the default, at the effort kept.
 */
export function Picker({ value: given, onChange, disabled }: { value: ConflictsClaude; onChange(next: ConflictsClaude): void; disabled: boolean }) {
  const models = useModels();
  const value = pickIn(models, given);
  return (
    <span className="conflicts__picker">
      <PillSelect
        label="Model for the fix"
        value={value.model}
        options={modelOptions(models)}
        disabled={disabled}
        onChange={(model) => {
          if (isOfferedIn(models, model)) onChange({ ...value, model });
        }}
      />
      <PillSelect
        label="Effort for the fix"
        value={value.effort}
        options={EFFORT_OPTIONS}
        disabled={disabled}
        onChange={(effort) => {
          if (isClaudeEffort(effort)) onChange({ ...value, effort });
        }}
      />
    </span>
  );
}

/**
 * Why a fix or a merge stopped, in words for the person at the screen. What Autopilot says of
 * itself in a plain sentence is shown as it is; a service's raw answer never is.
 */
export function stoppedWords(error: string | null, fallback: string): string {
  const said = (error ?? "").trim();
  if (said === "") return fallback;
  if (!/\banswered \d{3}\b/i.test(said) && !/[{}]/.test(said)) return said;
  if (/github/i.test(said)) return "GitHub gave an error while the conflicts were being fixed. Nothing was pushed.";
  return "A service the fix needs gave an error. Nothing was pushed.";
}

/** The way to a fix's log on Runners, once its task has started. */
function LogLink({ fix }: { fix: ConflictFix }) {
  if (fix.log === null || !isReady(PATHS.runLog)) return null;
  return (
    <Link className="text-link" href={pathTo(PATHS.runLog, { id: fix.log })}>
      Open the log
    </Link>
  );
}

const TOOK: Record<NonNullable<ConflictFile["took"]>, (base: string) => string> = {
  branch: () => "Kept the pull request's side as it was",
  base: (base) => `Took ${base}'s side as it was`,
  removed: () => "Removed",
};

const CHECK: Record<ConflictCheck["outcome"], { tone: Tone; label: string }> = {
  passed: { tone: "success", label: "Passed" },
  failed: { tone: "error", label: "Failed" },
  not_run: { tone: "neutral", label: "Not run" },
};

/** The model and effort a fix ran on, as people say it ("Sonnet 5.6 · High effort"), or null when it is not known. */
const fixModelName = (models: ModelsFrame, fix: ConflictFix): string | null =>
  typeof fix.model === "string" && fix.model.length > 0 && isClaudeEffort(fix.effort) ? choiceNameIn(models, { model: fix.model, effort: fix.effort }) : null;

/** What a fix did: how the two sides were put together, each file, and what was built and tested after. */
function Report({ fix, base, now }: { fix: ConflictFix; base: string; now: number }) {
  const models = useModels();
  const { result } = fix;
  if (result === null) return null;
  const age = formatAgo(result.at, now);
  const named = fixModelName(models, fix);
  const who = named === null ? "" : ` (${named})`;
  return (
    <div className="conflicts__report">
      {result.summary !== "" && (
        <div className="conflicts__part">
          <h4 className="conflicts__title">How it was fixed</h4>
          <p className="feature-text">{result.summary}</p>
        </div>
      )}
      {result.files.length > 0 && (
        <div className="conflicts__part">
          <h4 className="conflicts__title">By file</h4>
          <ul className="conflicts__files" role="list">
            {result.files.map((file) => (
              <li key={file.path} className="conflicts__file">
                <span className="conflicts__path">{file.path}</span>
                <span>
                  {file.note}
                  {!file.conflicted && <span className="caption"> No conflict: changed with the fix.</span>}
                  {file.took !== undefined && TOOK[file.took] !== undefined && (
                    <span className="conflicts__took"> {TOOK[file.took](result.base || base)}.</span>
                  )}
                </span>
              </li>
            ))}
          </ul>
        </div>
      )}
      <div className="conflicts__part">
        <h4 className="conflicts__title">Built and tested after</h4>
        {result.checks.length === 0 ? (
          <p className="caption">Nothing was built or tested after the fix.</p>
        ) : (
          <ul className="conflicts__checks" role="list">
            {result.checks.map((check, index) => {
              const mark = CHECK[check.outcome] ?? { tone: "neutral" as const, label: String(check.outcome) };
              return (
                <li key={index} className="conflicts__check">
                  <StatusMark tone={mark.tone} label={mark.label} />
                  <code className="conflicts__command">{check.command}</code>
                  {check.note !== "" && <span className="caption">{check.note}</span>}
                </li>
              );
            })}
          </ul>
        )}
      </div>
      <p className="caption conflicts__by">
        <SparkIcon />
        <span>
          {`Fixed by Claude${who} in commit ${result.headSha.slice(0, 7)}${age === "" ? "" : `, ${age}`}: ${result.base || base} merged into the branch. Nothing was rebased or pushed over.`}
        </span>
      </p>
    </div>
  );
}

type StepState = "done" | "now" | "failed" | "todo";

interface Step {
  label: string;
  state: StepState;
  note?: ReactNode;
}

const STEP: Record<StepState, { tone: Tone; says: string }> = {
  done: { tone: "success", says: "Done" },
  now: { tone: "primary", says: "Now" },
  failed: { tone: "error", says: "Stopped" },
  todo: { tone: "archived", says: "To come" },
};

/** A merge that met a conflict, as the steps it goes through, in the Merge button's place. */
function Steps({ steps }: { steps: Step[] }) {
  return (
    <ol className="conflict-steps">
      {steps.map((step) => (
        <li key={step.label} className="conflict-steps__step" data-state={step.state} aria-current={step.state === "now" ? "step" : undefined}>
          <span className="visually-hidden">{`${STEP[step.state].says}: `}</span>
          <StatusMark tone={STEP[step.state].tone} label={step.label} pulse={step.state === "now"} />
          {step.note !== undefined && <span className="caption conflict-steps__note">{step.note}</span>}
        </li>
      ))}
    </ol>
  );
}

const WORKING = "Working on the merge";
const DETECTED = "Merge conflict detected";

/** A Merge press on its way to the server, for a pull request known to conflict. */
const pressingSteps = (): Step[] => [
  { label: WORKING, state: "now" },
  { label: DETECTED, state: "todo" },
  { label: "Fixing the conflicts", state: "todo" },
  { label: "Merging", state: "todo" },
  { label: "Merged", state: "todo" },
];

/** The steps of a merge whose fix is at work, done or failed. */
function mergeSteps(pull: PullConflict, fix: ConflictFix, merge: ConflictMerge, now: number, models: ModelsFrame): Step[] {
  const base = pull.base ?? "its base branch";
  const who = fixModelName(models, fix);
  const log = <LogLink fix={fix} />;
  const fixed = fix.state === "fixed";
  const fixStep: Step =
    fix.state === "fixing"
      ? {
          label: "Fixing the conflicts",
          state: "now",
          note: (
            <>
              {`Claude${who === null ? "" : ` (${who})`} is merging ${base} into the branch and resolving what conflicts. It takes a few minutes. `}
              {log}
            </>
          ),
        }
      : fixed
        ? {
            label: "Fixed the conflicts",
            state: "done",
            note: (
              <>
                {fix.result ? `Commit ${fix.result.headSha.slice(0, 7)} is on the branch. ` : ""}
                {log}
              </>
            ),
          }
        : {
            label: "Could not fix the conflicts",
            state: "failed",
            note: (
              <>
                {`${stoppedWords(fix.error, "The fix failed, and nothing was pushed.")} `}
                {log}
              </>
            ),
          };
  const stopped = merge.state === "stopped";
  const mergeStep: Step = !fixed
    ? { label: "Merging", state: "todo" }
    : merge.state === "merged"
      ? { label: "Merging", state: "done" }
      : stopped
        ? { label: "Not merged", state: "failed", note: stoppedWords(merge.note, "Autopilot did not merge it.") }
        : { label: "Merging", state: "now", note: merge.note ?? "Waiting for the checks on the fix's commit." };
  const age = merge.at === null ? "" : formatAgo(merge.at, now);
  return [
    { label: WORKING, state: "done" },
    { label: DETECTED, state: "done", note: `${pullName(pull.pull)} conflicts with ${base}.` },
    fixStep,
    mergeStep,
    merge.state === "merged"
      ? { label: "Merged", state: "done", note: merge.note ?? (age === "" ? undefined : age) }
      : { label: "Merged", state: "todo" },
  ];
}

/** One pull request's part of the card. */
function PullSection({
  pull,
  view,
  heading,
  conflicts,
  pressing,
  onMerge,
  now,
}: {
  pull: PullConflict;
  view: Exclude<ConflictView, { kind: "none" }>;
  /** The card has more than one pull request: each part is headed by its repository. */
  heading: boolean;
  conflicts: Conflicts;
  pressing: boolean;
  onMerge: (() => void) | null;
  now: number;
}) {
  const headingId = useId();
  const models = useModels();
  const key = pullKey(pull.pull);
  const name = pullName(pull.pull);
  const base = pull.base ?? "its base branch";
  const asking = conflicts.asking.has(key);
  const refused = conflicts.refused[key] ?? null;
  const mayFix = conflicts.canFix && pull.blocked === null;
  const labelled = (label: string) => (heading ? `${label}: ${name}` : undefined);
  const picker = <Picker value={conflicts.pick} onChange={conflicts.setPick} disabled={asking || pressing} />;
  const fixButton = (label: string, variant: "secondary" | "tertiary") => (
    <Button
      variant={variant}
      size="compact"
      icon={<SparkIcon />}
      disabled={asking || pressing}
      onClick={() => conflicts.fixOnly(pull)}
      aria-label={asking ? undefined : labelled(label)}
    >
      {asking ? "Starting" : label}
    </Button>
  );
  // Merge again, as the page's own button does: the fix first when it still conflicts. Where the
  // page offers a merge, it is the one way to fix the conflicts: the card has no button of its own.
  const again = (label: string) =>
    onMerge !== null ? (
      <Button variant="secondary" size="compact" disabled={pressing} onClick={onMerge} aria-label={labelled(label)}>
        {label}
      </Button>
    ) : null;

  let body: ReactNode;
  if (view.kind === "conflict") {
    body = pressing && mayFix ? (
      <Steps steps={pressingSteps()} />
    ) : (
      <>
        <div className="conflicts__status">
          <StatusMark tone="attention" label="Conflicts" />
          <span>{`${name} has merge conflicts with ${base}, so GitHub cannot merge it.`}</span>
        </div>
        {view.last !== null && <p className="caption">{`Last time: ${view.last}`}</p>}
        {pull.blocked !== null ? (
          <p className="caption">{pull.blocked}</p>
        ) : !conflicts.canFix ? (
          <p className="caption">Autopilot has nowhere to keep a fix yet, so it cannot fix them.</p>
        ) : (
          <>
            <p className="caption">
              {onMerge !== null
                ? `Merge feature fixes them first, then merges by itself. Claude merges ${base} into the branch, resolves what conflicts, and builds and tests the result. Nothing is rebased or pushed over.`
                : `Claude can merge ${base} into the branch, resolve what conflicts, and build and test the result. Nothing is rebased or pushed over.`}
            </p>
            {onMerge === null && (
              <div className="conflicts__actions">
                {picker}
                {fixButton("Fix conflicts", "secondary")}
              </div>
            )}
          </>
        )}
      </>
    );
  } else if (view.kind === "merge") {
    const { fix, merge } = view;
    const failed = fix.state === "failed";
    const stopped = fix.state === "fixed" && merge.state === "stopped";
    body = (
      <>
        <Steps steps={pressing && failed ? pressingSteps() : mergeSteps(pull, fix, merge, now, models)} />
        {failed && !pressing && mayFix && (
          <div className="conflicts__actions">
            {again("Try again") ?? (
              <>
                {picker}
                {fixButton("Fix conflicts", "secondary")}
              </>
            )}
          </div>
        )}
        {stopped && !pressing && <div className="conflicts__actions">{again("Try again")}</div>}
        <Report fix={fix} base={base} now={now} />
      </>
    );
  } else {
    const { fix } = view;
    const named = fixModelName(models, fix);
    const who = named === null ? "" : ` (${named})`;
    body =
      fix.state === "fixing" ? (
        <>
          <div className="conflicts__status" role="status">
            <StatusMark tone="primary" label="Fixing conflicts" pulse />
            <span className="caption">{`Claude${who} is merging ${base} into the branch and resolving what conflicts. It takes a few minutes.`}</span>
            <LogLink fix={fix} />
          </div>
          {onMerge !== null && (
            <p className="caption">
              When it is done, look at the fix and merge. Or press Merge feature now: it merges by itself once the conflicts are fixed.
            </p>
          )}
        </>
      ) : fix.state === "fixed" ? (
        <>
          <div className="conflicts__status">
            <StatusMark tone="success" label="Conflicts fixed" />
            <span>{`${name} no longer conflicts with ${base}. Look at the fix, then merge.`}</span>
            <LogLink fix={fix} />
          </div>
          <Report fix={fix} base={base} now={now} />
        </>
      ) : pressing && mayFix ? (
        <Steps steps={pressingSteps()} />
      ) : (
        <>
          <div className="conflicts__status">
            <StatusMark tone="error" label="Could not fix" />
            <span>{stoppedWords(fix.error, "The fix failed, and nothing was pushed.")}</span>
            <LogLink fix={fix} />
          </div>
          {mayFix && (
            <div className="conflicts__actions">
              {again("Try again") ?? (
                <>
                  {picker}
                  {fixButton("Try again", "secondary")}
                </>
              )}
            </div>
          )}
        </>
      );
  }

  const section = (
    <>
      {body}
      {refused !== null && <Notice>{`Claude was not asked. ${refused}`}</Notice>}
    </>
  );
  return heading ? (
    <section className="conflicts__pull" aria-labelledby={headingId}>
      <h3 className="conflicts__repo" id={headingId}>
        {name}
      </h3>
      {section}
    </section>
  ) : (
    <div className="conflicts__pull">{section}</div>
  );
}

/**
 * Merge conflicts: for each of the ticket's pull requests that conflicts with its base branch,
 * what is being done about it. There is one control for it at any moment. Where the page offers
 * a merge, that is the page's Merge feature, which fixes and then merges by itself: the card
 * says so and has no button of its own (the model and effort are picked in the merge's confirm).
 * Where it offers none, the card has "Fix conflicts", with the model and effort. A fix asked for
 * alone that is at work says that a Merge press now merges once it is done. After a Merge press
 * the card shows the steps as they pass, in the Merge button's place: working on the merge, merge
 * conflict detected, fixing the conflicts (with the way to the log), merging, merged. A fix that
 * failed, or a merge that stopped after it, says why, with one Try again.
 *
 * It shows only when there is something to say: nothing conflicts and no fix is of the pull
 * request as it stands, and there is no card. Nothing is said of a pull request the page has as
 * merged or closed.
 */
export function ConflictCard({
  conflicts,
  pressing,
  onMerge,
}: {
  conflicts: Conflicts;
  /** A Merge press is on its way to the server. */
  pressing: boolean;
  /** Opens the page's merge, as its Merge button does. Null when the page offers no merge. */
  onMerge: (() => void) | null;
}) {
  const now = useNow();
  const shown = conflicts.pulls.flatMap((pull, index) => {
    const view = conflicts.views[index];
    return view === undefined || view.kind === "none" ? [] : [{ pull, view }];
  });
  if (shown.length === 0) return null;
  return (
    <Card title="Merge conflicts">
      <div className="conflicts">
        {shown.map(({ pull, view }) => (
          <PullSection
            key={pullKey(pull.pull)}
            pull={pull}
            view={view}
            heading={conflicts.pulls.length > 1}
            conflicts={conflicts}
            pressing={pressing}
            onMerge={onMerge}
            now={now}
          />
        ))}
      </div>
    </Card>
  );
}

/** What a merge is doing about a conflict, where the page's Merge button is while it does. */
export function MergeNow({ words }: { words: string }) {
  return (
    <span className="conflicts-now" role="status">
      <StatusMark tone="primary" label={words} pulse />
    </span>
  );
}
