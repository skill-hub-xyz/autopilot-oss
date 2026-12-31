import { isRepoAsk, readShownAsk, type RequestedFindings } from "@autopilot/core/screens";
import { useEffect, useMemo, useRef, useState } from "react";
import { useActions, useUpdating, useWait } from "../../api/actions";
import { failureWords, useResource } from "../../api/resource";
import type { AutoMergeLine, FeatureDetail, FeatureMergeResult } from "../../api/types";
import { Button, ButtonLink } from "../../components/Button";
import { Card } from "../../components/Card";
import { DataAge } from "../../components/DataAge";
import { EmptyState } from "../../components/EmptyState";
import { AlertIcon, InboxIcon, RefreshIcon, SparkIcon } from "../../components/icons";
import { Notice } from "../../components/Notice";
import { StatusPill } from "../../components/StatusPill";
import { LateWaits, WaitMark } from "../../components/Waiting";
import { ExternalLink } from "../../components/ExternalLink";
import { plural } from "../../lib/format";
import { useNow } from "../../lib/hooks";
import type { Params } from "../../lib/router";
import { Link, routeTo } from "../../lib/router";
import { PATHS, isReady } from "../../routes";
import {
  NOT_AUTOPILOTS,
  answerQuestions,
  featureKey,
  getFeature,
  mergeFeature,
  requestChanges,
  startAnyway,
  startOver,
  takeOffAutopilot,
  tryAgain,
} from "../development/api";
import { shortName } from "../development/labels";
import { News } from "../home/News";
import { useAlertsHere } from "../../shell/alerts";
import { AlertsOffHere } from "../../shell/AlertsOffer";
import { AskCard } from "../run/Session";
import { useAnswer } from "../run/useRun";
import { sendPath, sentPath } from "../send/SendControl";
import { TicketTop, runPath } from "../ticket/TicketTop";
import { HeldCard, HeldPill } from "../held";
import { linearCloses, runShows } from "../waits";
import { ConflictCard, MergeNow } from "./ConflictCard";
import { fixingWords, pullKey, useConflicts } from "./conflicts";
import { FileLinks, FilesChanged } from "./FilesChanged";
import { FixExplained } from "./FixExplained";
import { MergeConfirm, mergeFormOf } from "./MergeConfirm";
import { SignInToMerge } from "./AsYou";
import { openFindingsOf } from "./CodeReview";
import { behindOf } from "./behind";
import { RequestChangesCard } from "./RequestChanges";
import { ReviewingCard } from "./Reviewing";
import { SecurityCheck } from "./SecurityCheck";
import { Evidence, PostForm, Repositories, Runs, Thread, newPostKey } from "./parts";
import "../development/development.css";
import "./feature.css";
import { NotYours, isNotYours } from "../mine";

/** How often the page asks again while it is looked at. */
export const REFRESH_MS = 60_000;

const nameOf = (pull: { repo: string; number: number }) => `${shortName(pull.repo)} #${pull.number}`;

/** A post sent again while Autopilot may still be starting on the first: nothing was done twice. */
const STARTING = "Sent already. Autopilot is starting on it.";

/**
 * What a merge did, part by part: "Merged api #12. app #40 was not
 * merged: checks are still running. Not tried: site #7."
 */
function mergedWords(result: FeatureMergeResult, joined?: ReadonlySet<string>): { tone: "done" | "failed"; text: string } {
  if (result.refused !== null) return { tone: "failed", text: `Nothing was merged. ${result.refused}` };
  // A conflict is being fixed first: the merge follows by itself, and the card shows its steps.
  const fixing = fixingWords(result, joined);
  if (fixing !== null && result.failed === null) return { tone: "done", text: fixing };
  const names = result.merged.map(nameOf);
  const done = fixing ?? (names.length === 0 ? "Nothing was merged." : `Merged ${names.join(" and ")}.`);
  if (result.failed === null) return { tone: "done", text: done };
  const failed = `${nameOf(result.failed)} was not merged. ${result.failed.reason}`;
  const untried = result.untried.length > 0 ? `Not tried: ${result.untried.map(nameOf).join(", ")}.` : "";
  return { tone: "failed", text: [done, failed, untried].filter(Boolean).join(" ") };
}

type Mode =
  | { mode: "idle" }
  | { mode: "confirm_merge" }
  | { mode: "merging" }
  | { mode: "changes" }
  | { mode: "confirm_drop" }
  | { mode: "dropping" }
  | { mode: "starting" }
  | { mode: "confirm_start_over" }
  | { mode: "starting_over" };

function FeatureView({
  detail,
  error,
  loading,
  reload,
}: {
  detail: FeatureDetail;
  error: string | null;
  loading: boolean;
  reload: () => void;
}) {
  const now = useNow();
  const actions = useActions();
  const [mode, setMode] = useState<Mode>({ mode: "idle" });
  const [news, setNews] = useState<{ tone: "done" | "failed"; text: string } | null>(null);
  const confirmBox = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (mode.mode === "confirm_merge" || mode.mode === "confirm_drop" || mode.mode === "confirm_start_over") {
      confirmBox.current?.querySelector("button")?.focus();
    }
  }, [mode.mode]);

  // Every action here has the page, and whatever else is on screen, read again the moment the
  // server answers it. What lands later is waited for (api/actions.tsx), as on every screen:
  // after a post that starts a run, until the run shows, with the runs the ticket had then to
  // tell the new one by; after a merge, until Linear has closed the ticket. Meanwhile the header
  // says so in the place of the state, and Watch live leads to the run page, which waits too.
  const runWait = useWait(detail.key, "run");
  // A run sent for on its own page shows there first: once it shows here too, this page says so.
  // Claude fixing merge conflicts also reads as an agent working, with no run: that is not the run.
  const runLive = detail.status === "agent_working" && detail.conflicts === undefined;
  const waiting = runWait !== null && !runWait.late && !runLive;
  const closing = useWait(detail.key, "merge");
  const stopping = useWait(detail.key, "stop");
  const going = (wait: typeof closing) => (wait !== null && !wait.late ? wait : null);
  // What stands where the state stood, until it shows.
  const marked = waiting ? runWait : (going(closing) ?? going(stopping));
  const updating = useUpdating(detail.key);
  const runSent = () => actions.wait(runShows(detail.key, detail.runs.map((run) => run.runId)));

  // The question or plan the last run's session waits on, as its run page has it, read again with
  // core's reader: the answer goes to that session, from here as from there. Taken, the card gives
  // way to what was sent; one that starts the ticket's next run is waited for as a Try again is.
  const pending = useMemo(() => {
    const read = detail.pending ? readShownAsk(detail.pending) : null;
    return read !== null && detail.runs.some((run) => run.runId === read.runId) ? read : null;
  }, [detail.pending, detail.runs]);
  const answering = useAnswer(pending?.runId ?? null, (resumes) => {
    if (resumes) runSent();
  });
  const said = answering.now;
  useEffect(() => {
    if (said.step !== "sent") return;
    setNews({
      tone: "done",
      text: said.resumes && pending !== null && isRepoAsk(pending)
        ? "Sent. Autopilot checks the repository again with your pick, then the coding run starts."
        : said.resumes
        ? "Sent. Autopilot starts the run again, and Claude goes on from where it stopped, with your answer."
        : "Sent. Claude goes on with your answer.",
    });
  }, [said]);
  const asking = pending !== null && !(said.step === "sent" && said.askId === pending.askId) ? pending : null;

  // A pull request that conflicts with its base branch: Merge fixes it first, then merges by itself.
  const conflicts = useConflicts(detail, mode.mode === "merging");
  // That merge happens with nobody pressing anything, and its steps go once the pull request
  // shows as merged: the page says it where the press's words stood, as a press that merges does.
  const { landed } = conflicts;
  useEffect(() => {
    if (landed !== null) setNews({ tone: "done", text: landed });
  }, [landed]);

  // The server lists every open pull request here only when each of them may be merged now.
  const merges = detail.can.merge;
  // What was written before a pull request's latest commit: the Merge confirm says so.
  const behind = behindOf(detail);
  const canMergeAll = merges.length > 0;
  const openMerge = () => setMode({ mode: "confirm_merge" });

  const merge = () => {
    // The fixes at work that the press joins: the news says the merge follows them.
    const joined = new Set(mergeFormOf(merges, conflicts).joins.map((pull) => pullKey(pull.pull)));
    setMode({ mode: "merging" });
    mergeFeature(detail.key, merges, conflicts.mergePick).then(
      (result) => {
        setMode({ mode: "idle" });
        setNews(mergedWords(result, joined));
        // A conflict it met is being fixed first: the card shows the fix at once.
        conflicts.pressed(result);
        // Linear closes a ticket a few seconds after its pull request merges: until it has, the
        // page would show a merged pull request beside an open ticket.
        if (result.merged.length > 0 && !detail.doneEarly && detail.state !== null) {
          actions.wait(linearCloses(detail.key, detail.state));
        }
      },
      (cause: unknown) => {
        setMode({ mode: "idle" });
        setNews({ tone: "failed", text: `Nothing was merged. ${failureWords(cause)}` });
      },
    );
  };
  const answer = async (text: string, postKey: string) => {
    const posted = await answerQuestions(detail.key, text, postKey);
    setNews({
      tone: "done",
      text: posted.starting ? STARTING : "Sent. The answer is on the ticket, and Claude starts again with it.",
    });
    runSent();
  };
  // A ticket that stopped starts again from here, with words for Claude or without.
  const retry = async (text: string, postKey: string) => {
    const posted = await tryAgain(detail.key, text, postKey);
    setNews({
      tone: "done",
      text: posted.starting
        ? STARTING
        : text === ""
          ? "Sent. Autopilot starts on the ticket again."
          : "Sent. What you wrote is on the ticket, and Autopilot starts again with it.",
    });
    runSent();
  };
  const drop = () => {
    setMode({ mode: "dropping" });
    takeOffAutopilot(detail.key).then(
      () => {
        setMode({ mode: "idle" });
        setNews({ tone: "done", text: `${detail.key} is off Autopilot. Its label is off in Linear, and Home no longer shows it.` });
      },
      (cause: unknown) => {
        setMode({ mode: "idle" });
        setNews({ tone: "failed", text: `It is still on Autopilot. ${failureWords(cause)}` });
      },
    );
  };
  // A ticket that stopped, started over: its next run begins afresh on a new branch, and is waited
  // for as a Try again's is. The press keeps its key until it gets there: pressed again after a
  // failure, the ticket's note is not written twice.
  const overKey = useRef<string | null>(null);
  const [overFailed, setOverFailed] = useState<string | null>(null);
  // Words in Try again's box: Start over sends none, and its confirm says so.
  const [retryWords, setRetryWords] = useState(false);
  const startAfresh = () => {
    overKey.current ??= newPostKey();
    setMode({ mode: "starting_over" });
    setOverFailed(null);
    startOver(detail.key, overKey.current).then(
      (posted) => {
        overKey.current = null;
        setMode({ mode: "idle" });
        setNews({ tone: "done", text: posted.starting ? STARTING : "Sent. Autopilot starts the ticket over, on a new branch." });
        runSent();
      },
      (cause: unknown) => {
        setMode({ mode: "confirm_start_over" });
        setOverFailed(failureWords(cause));
      },
    );
  };
  const closeOver = () => {
    setMode({ mode: "idle" });
    setOverFailed(null);
  };
  // A held ticket, started now though what blocks it has not merged: the run is waited for as a Try again is.
  const startNow = () => {
    setMode({ mode: "starting" });
    startAnyway(detail.key).then(
      (started) => {
        setMode({ mode: "idle" });
        setNews({
          tone: "done",
          text: started.already ? "It was started already." : "Sent. Autopilot starts on the ticket now, without waiting.",
        });
        runSent();
      },
      (cause: unknown) => {
        setMode({ mode: "idle" });
        setNews({ tone: "failed", text: `Not started. ${failureWords(cause)}` });
      },
    );
  };
  // A run is under way: the page leads to it, as Development's list and Home do. One just sent
  // for leads there too, to the run page waiting for it.
  const runPage = isReady(PATHS.run) ? runPath(detail.key) : null;
  // Claude fixing a pull request's merge conflicts is an agent's work with no run to watch: its steps are on this page.
  const alerts = useAlertsHere();
  const watchPath = runPage === null ? null : runLive ? runPage : waiting ? sentPath(detail.key, runWait.since) : null;
  // Older APIs leave these out.
  const account = detail.account ?? null;
  // A reviewer reads the page as its person does, with nothing to steer (docs/how-it-works.md, "Reviewers").
  const reviewer = detail.viewer === "reviewer";
  const canRetry = detail.can.retry === true;
  const canDrop = detail.can.drop === true;
  // Sent: it is starting, so it is not offered again until the run shows, or 3 minutes go by.
  const canStartOver = detail.can.startOver === true && !waiting;
  const overWait = canStartOver || waiting ? null : (detail.can.startOverWait ?? null);
  const overOpen = mode.mode === "confirm_start_over" || mode.mode === "starting_over";
  // Its own confirm open, it stays as it is: a second press closes the confirm.
  const overButton = canStartOver ? (
    <Button
      variant="secondary"
      disabled={mode.mode !== "idle" && mode.mode !== "confirm_start_over"}
      aria-expanded={overOpen}
      onClick={() => (overOpen ? closeOver() : setMode({ mode: "confirm_start_over" }))}
    >
      Start over
    </Button>
  ) : overWait !== null ? (
    <p className="caption">Start over waits. {overWait}</p>
  ) : null;
  // The confirm stands right under the row of the button it answers.
  const overConfirm = overOpen && (
    <div className="feature-confirm" ref={confirmBox}>
      <p>
        Start this ticket over? The next run begins from the ticket as it is now, on a new branch. Earlier runs stay listed;
        their work is not carried over.{retryWords && " What you wrote above is not sent."}
      </p>
      {overFailed !== null && (
        <p className="feature-confirm__failed" role="alert">
          Not sent. {overFailed}
        </p>
      )}
      <div className="feature-confirm__actions">
        <Button variant="primary" disabled={mode.mode === "starting_over"} onClick={startAfresh}>
          {mode.mode === "starting_over" ? "Starting over" : "Start over"}
        </Button>
        <Button variant="ghost" disabled={mode.mode === "starting_over"} onClick={closeOver}>
          Cancel
        </Button>
      </div>
    </div>
  );
  // Linear has the ticket as Done while a part is open: the server reopens it before it posts.
  const reopens = detail.doneEarly;
  const changes = async (text: string, postKey: string, findings: RequestedFindings[]) => {
    const posted = await requestChanges(detail.key, text, postKey, findings);
    setMode({ mode: "idle" });
    // Ticked findings that did not fit in one request: they can be sent once this run is done.
    // A press sent before says so too.
    const left = posted.left ?? 0;
    const behind = left === 0 ? "" : ` ${plural(left, "ticked finding")} did not fit and ${left === 1 ? "was" : "were"} not sent: send ${left === 1 ? "it" : "them"} after this run.`;
    setNews({
      tone: "done",
      text:
        (posted.starting
          ? STARTING
          : reopens
            ? "Sent. The ticket is open again, the changes are on it, and Autopilot carries on in the open pull request."
            : "Sent. The changes are on the ticket, and Autopilot carries on in the open pull request.") + behind,
    });
    runSent();
  };

  return (
    <>
      <TicketTop
        ticketKey={detail.key}
        on="ticket"
        title={detail.title}
        meta={
          <>
            <span className="feature-key">
              <ExternalLink href={detail.url}>{detail.key} in Linear</ExternalLink>
            </span>
            {marked !== null ? (
              <WaitMark wait={marked} variant="pill" />
            ) : detail.held ? (
              <HeldPill />
            ) : (
              <StatusPill status={detail.status} />
            )}
            {detail.conflicts && <span className="caption">{detail.conflicts.line}</span>}
            {marked !== null && marked.note !== null ? (
              <span className="caption">{marked.note}</span>
            ) : (
              detail.state !== null && <span className="caption">{detail.state}</span>
            )}
            <span className="caption">
              <DataAge at={detail.generatedAt} failed={error !== null} updating={updating} />
            </span>
          </>
        }
      >
        {detail.can.requestChanges && (
          <Button variant="tertiary" disabled={mode.mode !== "idle"} onClick={() => setMode({ mode: "changes" })}>
            Request changes
          </Button>
        )}
        {canDrop && (
          <Button variant="tertiary" disabled={mode.mode !== "idle"} onClick={() => setMode({ mode: "confirm_drop" })}>
            Take off Autopilot
          </Button>
        )}
        {conflicts.now !== null ? (
          <MergeNow words={conflicts.now} />
        ) : (
          canMergeAll && (
            // Its own confirm open, it stays as it is: a second press closes the confirm.
            <Button
              variant="primary"
              disabled={mode.mode !== "idle" && mode.mode !== "confirm_merge"}
              aria-expanded={mode.mode === "confirm_merge"}
              onClick={() => setMode(mode.mode === "confirm_merge" ? { mode: "idle" } : { mode: "confirm_merge" })}
            >
              Merge feature · {plural(merges.length, "PR")}
            </Button>
          )
        )}
        {/* The run page is this ticket's other side: going there adds nothing to the way back. */}
        {watchPath !== null && (
          <ButtonLink variant={canMergeAll ? "secondary" : "primary"} {...routeTo(watchPath, { replace: true })}>
            Watch live
          </ButtonLink>
        )}
        <Button variant="ghost" icon={<RefreshIcon />} disabled={loading} onClick={reload}>
          {loading ? "Refreshing" : "Refresh"}
        </Button>
      </TicketTop>
      <div className="feature">
        {/* A confirm is the answer to the button above it: it stands right under the page's row of actions. */}
        {(mode.mode === "confirm_merge" || mode.mode === "merging") && (
          <MergeConfirm
            merges={merges}
            conflicts={conflicts}
            behind={merges.flatMap((pull) => {
              const was = behind.get(pullKey(pull));
              return was ? [was] : [];
            })}
            merging={mode.mode === "merging"}
            onMerge={merge}
            onCancel={() => setMode({ mode: "idle" })}
            boxRef={confirmBox}
            afterStop={detail.afterStop ?? null}
            openFindings={openFindingsOf(detail, merges)}
          />
        )}
        {(mode.mode === "confirm_drop" || mode.mode === "dropping") && (
          <div className="feature-confirm" ref={confirmBox}>
            <p>
              Take {detail.key} off Autopilot? Its label comes off in Linear, and Home no longer shows it. Nothing else on the
              ticket changes.
            </p>
            <div className="feature-confirm__actions">
              <Button variant="primary" disabled={mode.mode === "dropping"} onClick={drop}>
                {mode.mode === "dropping" ? "Taking it off" : "Take it off"}
              </Button>
              <Button variant="ghost" disabled={mode.mode === "dropping"} onClick={() => setMode({ mode: "idle" })}>
                Cancel
              </Button>
            </div>
          </div>
        )}
        {mode.mode === "changes" && (
          <RequestChangesCard detail={detail} reopens={reopens} onSend={changes} onCancel={() => setMode({ mode: "idle" })} />
        )}
        {error !== null && (
          <Notice
            action={
              <Button variant="tertiary" size="compact" onClick={reload}>
                Retry
              </Button>
            }
          >
            The request failed. {error} Showing what was loaded before.
          </Notice>
        )}
        {/* A run goes, or is starting, and nothing would tell the person when it asks or stops. */}
        {(runLive || waiting) && alerts.state === "off" && !alerts.offered && <AlertsOffHere onTurnOn={alerts.turnOn} />}
        <LateWaits about={detail.key} />
        {news !== null &&
          (news.tone === "failed" ? (
            <Notice
              action={
                <Button variant="ghost" size="compact" onClick={() => setNews(null)}>
                  Dismiss
                </Button>
              }
            >
              {news.text}
            </Notice>
          ) : (
            <News onDismiss={() => setNews(null)}>{news.text}</News>
          ))}
        {/* Held for the tickets that block it in Linear. Sent: the run is starting, so it no longer reads as held. */}
        {detail.held && !waiting && (
          <HeldCard
            held={detail.held}
            ticketKey={detail.key}
            starting={mode.mode === "starting"}
            disabled={mode.mode !== "idle"}
            onStart={reviewer ? undefined : startNow}
          />
        )}
        <ConflictCard
          conflicts={conflicts}
          pressing={mode.mode === "merging"}
          onMerge={canMergeAll ? openMerge : null}
        />
        {/* Each open pull request's reviews: Approve, Request changes and Comment, and Ask for review. */}
        <ReviewingCard detail={detail} />
        {/* What Claude asks is its person's to answer: a reviewer reads it in the thread. */}
        {asking !== null && !reviewer && <AskCard pending={asking} step={said} onSend={answering.send} now={now} />}
        {pending === null && detail.can.answer && (
          <Card title="Claude needs you">
            {detail.questions.length > 0 && (
              <ol className="feature-questions">
                {detail.questions.map((question) => (
                  <li key={question}>{question}</li>
                ))}
              </ol>
            )}
            <PostForm
              label="Your answer"
              button="Send answer"
              hint="It goes to the ticket in Linear, and Claude starts again with it."
              onPost={answer}
            />
          </Card>
        )}
        {/* Sent: the run is starting, so the ticket no longer reads as stopped. */}
        {detail.stopped !== null && !waiting && <Notice>Stopped: {detail.stopped}</Notice>}
        {detail.stopped !== null && (account !== null || canRetry) && (
          <Card title="Why it stopped">
            {account !== null ? (
              <p className="feature-text">{account}</p>
            ) : (
              <p className="caption">The run left no account of its own.</p>
            )}
            {/* Sent: it is starting. Once 3 minutes go by without the run, it may be tried again. */}
            {canRetry && !waiting && (
              <PostForm
                optional
                label="Anything Claude should know? (optional)"
                button="Try again"
                hint="What you write goes to the ticket, and Autopilot starts again with it. Leave it empty to try again as it is."
                onPost={retry}
                beside={overButton}
                waits={overOpen}
                onWords={setRetryWords}
              />
            )}
            {canRetry && !waiting && overConfirm}
          </Card>
        )}
        {/* Not beside Try again (questions wait for an answer): on its own, under the cards that ask them. */}
        {!(detail.stopped !== null && canRetry && !waiting) && overButton !== null && !reviewer && (
          <div className="feature-start-over">
            <div className="feature-confirm__actions">{overButton}</div>
            {overConfirm}
          </div>
        )}
        {detail.doneEarly && (
          <p className="caption">
            Linear marks a ticket Done when its first pull request merges. Its open pull requests can still be merged here.
          </p>
        )}
        {/* Merge goes out in the reader's name: when Autopilot cannot act as them, one way of saying it. */}
        {detail.can.asYou ? (
          <SignInToMerge why={detail.can.asYou} />
        ) : (
          detail.can.mergeWait !== null && <p className="caption">Merge waits. {detail.can.mergeWait}</p>
        )}
        {/* Settings, Runs' "Merge automatically", while it is on: merged at the next look, or what holds it. */}
        {detail.autoMerge && <p className="caption">{autoMergeWords(detail.autoMerge)}</p>}
        <FileLinks>
          <Repositories detail={detail} />
          <FixExplained detail={detail} />
          <SecurityCheck detail={detail} />
          <FilesChanged detail={detail} />
        </FileLinks>
        <div className="feature__columns">
          <div className="feature__main">
            <Evidence detail={detail} />
          </div>
          <div className="feature__side">
            <Thread detail={detail} now={now} />
            <Runs
              runs={detail.runs}
              at={detail.ages.linear}
              now={now}
              links={
                <>
                  {runPage !== null && detail.runs.length > 0 && (
                    <Link className="text-link" href={watchPath ?? runPage} replace>
                      {watchPath !== null ? "Watch live" : "See last run"}
                    </Link>
                  )}
                  {isReady(PATHS.runners) && (
                    <Link className="text-link" href={PATHS.runners}>
                      Open Runners
                    </Link>
                  )}
                </>
              }
            />
          </div>
        </div>
      </div>
    </>
  );
}

/**
 * A ticket Autopilot has not worked on has no page of its own yet: Linear has it, and its run
 * page starts it. The page says so, and leads there, instead of a failure.
 */
function NotStarted({ ticketKey }: { ticketKey: string }) {
  return (
    <EmptyState
      role="status"
      icon={<InboxIcon />}
      line="Autopilot has not worked on this ticket"
      detail={`${ticketKey} has no runs, pull requests or questions to show yet, or Linear has no such ticket in the team. Its page fills in once a run starts.`}
      action={
        isReady(PATHS.run) && (
          <ButtonLink variant="primary" icon={<SparkIcon />} {...routeTo(sendPath(ticketKey), { replace: true })}>
            Send to Autopilot
          </ButtonLink>
        )
      }
    />
  );
}

/**
 * Feature detail, the ticket's page: one of Autopilot's tickets across its repositories. The
 * evidence a person needs before merging, the thread with Claude, the runs, and every answer
 * and action: merge the feature, answer Claude, ask for changes, try again, take it off
 * Autopilot. Its top is the one the ticket's run page has too (TicketTop), with the switch
 * between the two in every state.
 */
export function FeaturePage({ params }: { params: Params }) {
  const key = params.key ?? "";
  const feature = useResource(featureKey(key), (signal) => getFeature(key, signal), { refreshMs: REFRESH_MS });
  const { data, error, loading, reload } = feature;

  // Another person's ticket, for a member (Team, step 2): whose it is, and nothing of it.
  if (isNotYours(error)) {
    return (
      <>
        <TicketTop ticketKey={key} on="ticket" title={key} />
        <NotYours line={error} />
      </>
    );
  }
  if (data === null) {
    return (
      <>
        <TicketTop ticketKey={key} on="ticket" title={key} />
        {error === NOT_AUTOPILOTS ? (
          <NotStarted ticketKey={key} />
        ) : error === null ? (
          <div className="feature" aria-busy="true">
            <p className="visually-hidden" role="status">
              Loading {key}
            </p>
            <Card title="Repositories">
              <div className="feature-skeleton" aria-hidden="true">
                <span className="skeleton" />
                <span className="skeleton" />
              </div>
            </Card>
          </div>
        ) : (
          <EmptyState
            role="alert"
            icon={<AlertIcon />}
            line="The request failed"
            detail={`${key} could not be loaded. ${error}`}
            action={
              <Button variant="tertiary" onClick={reload}>
                Retry
              </Button>
            }
          />
        )}
      </>
    );
  }
  return <FeatureView detail={data} error={error} loading={loading} reload={reload} />;
}

/**
 * The line by Merge while Settings, Runs' "Merge automatically" is on: Autopilot merges the ticket
 * at its next look, in whose name, or the one thing that holds it. Merge stays a person's to press.
 */
export function autoMergeWords(line: AutoMergeLine): string {
  if (line.waits !== null) return `Merge automatically waits: ${line.on !== null ? `${line.on}: ` : ""}${line.waits}`;
  const name = line.as === null ? "as its GitHub App" : `in ${line.as}'s name`;
  return `Merge automatically is on: Autopilot merges it within a minute, ${name}, unless you merge it first.`;
}
