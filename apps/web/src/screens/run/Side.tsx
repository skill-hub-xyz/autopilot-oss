import type { FigmaSource, PlanItemStatus, RunEvent, RunSources, RunSummary, TicketRuns } from "../../api/types";
import { Card } from "../../components/Card";
import { DataAge } from "../../components/DataAge";
import { ExternalLink } from "../../components/ExternalLink";
import { formatAgo, plural } from "../../lib/format";
import { repoLabel } from "../../lib/labels";
import { PHASES, SIGN_IN_WITHIN_REACH, signInWithinReachLine, usageTotal } from "@autopilot/core/screens";
import { choiceNameIn, useModels } from "../../lib/models";
import { UsedFacts } from "./Used";
import { changesOf, checklistOf, endOf, sourcesOf, type FileChange, type StepsRead } from "./derive";
import { PlanMark, type PlanMarkStatus } from "./marks";

/** When a region's data came, and whether the last try to refresh it failed. */
interface Age {
  at: number | null;
  failed: boolean;
  /** The time. Leave it out to use the clock. */
  now?: number;
}

const ageOf = ({ at, failed, now }: Age) => <DataAge at={at} failed={failed} now={now === undefined ? undefined : () => now} />;

/** How much of the run's steps there is to go on: see stepsRead. `done`: nothing more will come. */
interface Steps {
  steps: StepsRead;
  done: boolean;
}

/**
 * What a region says when the steps hold nothing for it. That the run has done none of it is
 * said only once its steps have been read, and that it did none of it only once they are all in.
 */
function emptyText({ steps, done }: Steps, words: { unavailable: string; loading: string; none: string; noneYet: string }) {
  if (steps === "unavailable") return words.unavailable;
  if (steps === "loading") return words.loading;
  return done ? words.none : words.noneYet;
}

/**
 * The run's checklist, as it last wrote it. Once the run is over, nothing on it is in progress.
 * When the work it was kept for is in a pull request the run opened, what it left open counts
 * as done: Claude Code reported the work done without ticking it off. That holds only for the
 * plan and the checklist of the work itself, written up to Implement; a later one (one kept
 * while fixing the checks, say) is not known to have been finished. Otherwise the step that was
 * under way shows as not finished.
 */
export function Plan({ events, over, steps, age }: { events: readonly RunEvent[]; over: boolean; steps: Steps; age: Age }) {
  const checklist = checklistOf(events);
  const finished = over && checklist !== null && checklist.phase <= IMPLEMENT && endOf(events)?.pr !== undefined;
  const items = checklist?.items.map((item) => ({ text: item.text, mark: markOf(item.status, over, finished) })) ?? null;
  const done = items?.filter((item) => item.mark === "done").length ?? 0;
  // Codex's word on the plan, when it gave one before any code was written.
  const verdict = [...events].reverse().find((event) => event.kind === "review" && event.phase <= 2);
  return (
    <Card
      title="Plan"
      end={
        <>
          {items !== null && items.length > 0 && <span>{`${done} of ${items.length} done`}</span>}
          {ageOf(age)}
        </>
      }
    >
      {items === null || items.length === 0 ? (
        <p className="run-quiet">
          {emptyText(steps, {
            unavailable: "Checklist unavailable.",
            loading: "Fetching the checklist.",
            none: "The run wrote no checklist.",
            noneYet: "No checklist yet.",
          })}
        </p>
      ) : (
        <ol className="run-plan">
          {items.map((item, index) => (
            <li key={`${index}:${item.text}`} className="run-plan__item" data-status={item.mark}>
              <PlanMark status={item.mark} />
              <span>{item.text}</span>
            </li>
          ))}
        </ol>
      )}
      {verdict !== undefined && <p className="run-plan__review">{verdict.title}</p>}
    </Card>
  );
}

const IMPLEMENT = PHASES.indexOf("Implement");

const markOf = (status: PlanItemStatus, over: boolean, finished: boolean): PlanMarkStatus =>
  !over ? status : finished ? "done" : status === "active" ? "stopped" : status;

/** Lines added, in green, and taken out, in red. "changed" when the counts are not known. */
function Counts({ add, del }: { add: number | null; del: number | null }) {
  if (add === null || del === null) return <>changed</>;
  return (
    <>
      <span className="run-count" data-sign="add">{`+${add}`}</span>{" "}
      <span className="run-count" data-sign="del">{`−${del}`}</span>
    </>
  );
}

/** The files the run has edited, with the lines it added and took out. */
export function Changes({ events, live, steps, age }: { events: readonly RunEvent[]; live: boolean; steps: Steps; age: Age }) {
  const { files, add, del } = changesOf(events);
  return (
    <Card
      title={live ? "Changes so far" : "Changes"}
      end={
        <>
          {(files.length > 0 || steps.steps === "read") && (
            <span className="run-changes__total">
              <Counts add={add} del={del} />
            </span>
          )}
          {ageOf(age)}
        </>
      }
    >
      {files.length === 0 ? (
        <p className="run-quiet">
          {emptyText(steps, {
            unavailable: "File changes unavailable.",
            loading: "Fetching the file changes.",
            none: "The run changed no files.",
            noneYet: "No files changed yet.",
          })}
        </p>
      ) : (
        <ul className="run-changes">
          {files.map((change: FileChange) => (
            <li key={change.file} className="run-change">
              <span className="run-change__file" title={change.file}>
                {change.file}
              </span>
              <span className="run-change__count">
                <Counts add={change.add} del={change.del} />
              </span>
            </li>
          ))}
        </ul>
      )}
    </Card>
  );
}

const UNKNOWN = "Not known yet";

/** Figma, as a coding run found it: see FigmaSource. */
export const FIGMA_WORDS: Record<FigmaSource, string> = {
  design: "Figma: the design the ticket links",
  // Settings may have Figma, but not for this repository: the run had no Figma tool, whatever the reason.
  unreachable: "The ticket links a Figma design, but Figma is not available to this run, so it cannot open it",
  none: "No Figma design linked",
  not_ui: "No Figma needed: not a UI change",
};

/**
 * Whether a run has cloned its repository: the step that says what it read (see sourcesOf),
 * or any step after the intake. A worker from before this was said still titled its clone so.
 * Past that, an account the steps lack will not come: a worker from before gave none, and a
 * line that was lost stays lost.
 */
const cloned = (events: readonly RunEvent[]) =>
  events.some((event) => event.phase >= 2 || (event.kind === "run" && event.title.startsWith("Cloned ")));

/**
 * What a coding run read besides the code, as it said when it cloned the repository: the
 * ticket with the comments it reads and the answers its description holds, the repository's
 * rules, Figma. When the steps lack it, that is all the screen says: not why.
 */
function Sources({
  ticket,
  from,
  events,
  steps,
}: {
  ticket: TicketRuns["ticket"];
  from: RunSources | null;
  events: readonly RunEvent[];
  steps: Steps;
}) {
  if (from === null) {
    return (
      <p className="run-quiet">
        {emptyText(cloned(events) ? { ...steps, done: true } : steps, {
          unavailable: "What the run read is unavailable.",
          loading: "Fetching what the run read.",
          none: "The run's steps do not say what it read.",
          noneYet: "What the run reads shows once it has cloned the repository.",
        })}
      </p>
    );
  }
  // Counted from what the description holds: not said to be the viewer's, as anyone may write it.
  const read = [
    ...(from.comments > 0 ? [`${plural(from.comments, "comment")} asking for changes`] : []),
    ...(from.answers > 0 ? [`${plural(from.answers, "answer")} to Claude's questions`] : []),
  ];
  return (
    <ul className="run-sources">
      <li className="run-sources__item">
        <span>
          {"Ticket "}
          <ExternalLink href={ticket.url}>{ticket.key}</ExternalLink>
          {read.map((part) => `, ${part}`).join("")}
        </span>
        <span className="run-sources__aside">
          {from.comments > 0
            ? "Its title and description, and the changes asked for on its pull request."
            : "Its title and description. Comments are not read."}
        </span>
      </li>
      <li className="run-sources__item" data-quiet={from.rules === null ? "" : undefined}>
        {/* Null also for a folder of that name, or a link to nothing or out of the repository. */}
        {from.rules === null ? "No repo rules: no CLAUDE.md file at the root" : `Repo rules in ${from.rules}`}
      </li>
      <li
        className="run-sources__item"
        data-quiet={from.figma === "none" || from.figma === "not_ui" ? "" : undefined}
        data-bad={from.figma === "unreachable" ? "" : undefined}
      >
        {FIGMA_WORDS[from.figma]}
      </li>
    </ul>
  );
}

/** The age of what two sources gave together: the older of the two, failed if either failed. */
export function olderAge(one: Age, other: Age): Age {
  const at = one.at === null || other.at === null ? null : Math.min(one.at, other.at);
  return { at, failed: one.failed || other.failed, now: one.now ?? other.now };
}

/**
 * What the run works from. A coding run: what it read besides the code, then its kind, the
 * model and effort, the repository, the branch. A planning run, which reads several repositories, names its ticket
 * instead. Unknown says so. The facts come from the ticket's runs and what a coding run read
 * from its steps, so such a card is as old as the older of the two.
 */
export function WorkingFrom({
  ticket,
  run,
  events,
  steps,
  age,
  eventsAge,
  now,
}: {
  ticket: TicketRuns["ticket"];
  run: RunSummary;
  events: readonly RunEvent[];
  steps: Steps;
  /** The ticket's runs'. */
  age: Age;
  /** The run's steps'. */
  eventsAge: Age;
  now: number;
}) {
  const models = useModels();
  const planning = run.planning === true;
  // What its Claude Code used: as the ticket records it, or, while it goes, as its sessions said on ending.
  const used = run.usage ?? usageTotal(events.flatMap((event) => (event.used === undefined ? [] : [event.used])));
  // Only when the relay that keeps Claude's sign-in with the worker was not used: as the ticket
  // records it, or, while it goes, as the run said. Nothing otherwise.
  const withinReach = run.signInWithinReach ?? signInWithinReachOf(events);
  return (
    <Card title="Working from" end={ageOf(planning ? age : olderAge(age, eventsAge))}>
      {!planning && <Sources ticket={ticket} from={sourcesOf(events)} events={events} steps={steps} />}
      <dl className="run-facts">
        {planning && (
          <>
            <dt>Ticket</dt>
            <dd>
              <ExternalLink href={ticket.url}>{ticket.key}</ExternalLink>
              <span className="run-facts__title">{ticket.title}</span>
            </dd>
          </>
        )}
        <dt>Kind</dt>
        <dd>{planning ? "Repository check: finds which repositories the ticket needs" : "Coding: changes the code and opens a pull request"}</dd>
        <dt>Model</dt>
        <dd>{run.claude ? choiceNameIn(models, run.claude) : UNKNOWN}</dd>
        <dt>Repository</dt>
        <dd>{run.repo === null ? UNKNOWN : repoLabel(run.repo)}</dd>
        {!planning && (
          <>
            <dt>Branch</dt>
            <dd>{run.branch ? <code className="run-facts__code">{run.branch}</code> : UNKNOWN}</dd>
          </>
        )}
        <dt>Started</dt>
        <dd>
          <time dateTime={run.startedAt}>{formatAgo(run.startedAt, now) || UNKNOWN}</time>
        </dd>
        {used !== null && (
          <>
            <dt>Used</dt>
            <dd>
              <UsedFacts total={used} />
            </dd>
          </>
        )}
        {run.pullUrl !== null && (
          <>
            <dt>Pull request</dt>
            <dd>
              <ExternalLink href={run.pullUrl}>Open the pull request</ExternalLink>
            </dd>
          </>
        )}
      </dl>
      {withinReach !== null && <p className="caption run-facts__note">{signInWithinReachLine(withinReach)}</p>}
    </Card>
  );
}

/** Why Claude's sign-in is within reach of the run's commands, as its event says. Null when none says so. */
function signInWithinReachOf(events: readonly RunEvent[]): string | null {
  const note = events.find((event) => event.kind === "run" && event.title === SIGN_IN_WITHIN_REACH)?.note?.trim();
  return note ? `${note.charAt(0).toLowerCase()}${note.slice(1)}` : null;
}
