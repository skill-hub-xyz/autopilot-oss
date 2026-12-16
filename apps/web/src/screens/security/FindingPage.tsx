import { checkFindingState, lastAcceptDay } from "@autopilot/core/screens";
import { Fragment, useEffect, useId, useRef, useState, type FormEvent } from "react";
import { SignedOutError } from "../../api/client";
import { failureWords, useResource, useResourceCache } from "../../api/resource";
import type { FindingBase, FindingDetail, FindingEvidence, FindingStateRequest } from "../../api/types";
import { CountedText } from "../../components/CountedText";
import { Button, ButtonLink } from "../../components/Button";
import { Card } from "../../components/Card";
import { CodeBlock } from "../../components/CodeBlock";
import { DataAge } from "../../components/DataAge";
import { EmptyState } from "../../components/EmptyState";
import { ExternalLink } from "../../components/ExternalLink";
import { AlertIcon, RefreshIcon, SparkIcon } from "../../components/icons";
import { Notice } from "../../components/Notice";
import { PageHeader } from "../../components/PageHeader";
import { StatusMark, StatusPill } from "../../components/StatusPill";
import { formatAgo } from "../../lib/format";
import { useNow } from "../../lib/hooks";
import type { Params } from "../../lib/router";
import { Link, cameFrom, goBack, isPlainClick, pathTo, routeTo } from "../../lib/router";
import { PATHS, isReady, routeFor } from "../../routes";
import { News } from "../home/News";
import { useActions, useWait } from "../../api/actions";
import { runStarts } from "../waits";
import { SendLink, sentPath } from "../send/SendControl";
import { FINDING_GONE, REASON_MAX, findingKey, getFinding, isNotThere, makeTicket, setFindingState } from "./api";
import {
  NO_BASE_FIX,
  dayText,
  epssText,
  eventTone,
  kindLabel,
  leadName,
  otherNames,
  placeText,
  repoName,
  scoreText,
  severityLabel,
  stateLabel,
} from "./labels";
import { ExploitedMark, NoBaseFixMark, NotThereYet, SeverityCell, StateMark, findingChanged, rowOf } from "./parts";
import "../../components/phase-bar.css";
import "../settings/settings.css";
import "./security.css";

/** How often the page asks again while it is looked at. */
export const REFRESH_MS = 60_000;

/** How long a risk is accepted for when the form opens: a quarter. The person may pick any day up to a year. */
const ACCEPT_DAYS = 90;

/** Today, and a day some days on, as UTC days: what the server goes by. */
const todayUtc = (now: number): string => new Date(now).toISOString().slice(0, 10);
const dayAfter = (now: number, days: number): string => todayUtc(now + days * 86_400_000);

/** A page of the app by its name, as its tab's title starts: "Security", "Home". Null: not one of ours. */
function nameOf(path: string): string | null {
  const found = routeFor(path.split(/[?#]/)[0] ?? "");
  return found === null ? null : (found.route.title(found.params).split(" · ")[0] ?? null);
}

/**
 * The way back: to the page this one was opened from, by its name, as the browser's Back goes,
 * so a list cut by a filter (Home's card opens it with ?need=decision) comes back as it was.
 * A page opened from none goes to Security.
 */
function BackLink() {
  const from = cameFrom();
  const name = from === null ? null : nameOf(from);
  if (from === null || name === null) {
    return (
      <Link className="sec-back text-link" href={PATHS.security}>
        <span aria-hidden="true">← </span>Security
      </Link>
    );
  }
  return (
    <a
      className="sec-back text-link"
      href={from}
      onClick={(event) => {
        if (!isPlainClick(event)) return;
        event.preventDefault();
        goBack(PATHS.security);
      }}
    >
      <span aria-hidden="true">← </span>
      <span className="visually-hidden">Back to </span>
      {name}
    </a>
  );
}

const STEPS = ["Found", "Ticket", "Pull request", "Fixed and verified"] as const;
type StepState = "done" | "active" | "waiting" | "stopped" | "todo";

/** Where a finding stands among its four steps. One set aside stops at Found. */
function stepStates(detail: FindingDetail): StepState[] {
  const { state, ticket, pull } = detail;
  const had = (there: boolean): StepState => (there ? "done" : "todo");
  if (state === "new") return ["waiting", "todo", "todo", "todo"];
  // Its pull request was merged, and the scan after still saw it: a new ticket waits on a person.
  if (state === "ticket" && pull?.state === "merged") return ["done", "waiting", "todo", "todo"];
  if (state === "ticket") return ["done", "active", "todo", "todo"];
  if (state === "fixing") {
    const merged = pull?.state === "merged";
    return ["done", had(ticket !== null), merged ? "done" : "active", merged ? "active" : "todo"];
  }
  if (state === "fixed") return ["done", had(ticket !== null), had(pull !== null), "done"];
  return ["stopped", "todo", "todo", "todo"];
}

const STEP_NOTE: Partial<Record<StepState, string>> = { waiting: " · needs you", stopped: " · set aside" };

function Steps({ detail }: { detail: FindingDetail }) {
  const states = stepStates(detail);
  const at = Math.max(0, states.findLastIndex((state) => state !== "todo"));
  return (
    <ol className="phase-bar sec-steps" aria-label={`Where it stands: ${STEPS[at]}, step ${at + 1} of ${STEPS.length}`}>
      {STEPS.map((name, index) => {
        const state = states[index] ?? "todo";
        return (
          <li
            key={name}
            className="phase-bar__phase"
            data-state={state}
            aria-current={state === "active" || state === "waiting" ? "step" : undefined}
          >
            <span className="phase-bar__bar" aria-hidden="true" />
            <span className="phase-bar__name">
              {name}
              {STEP_NOTE[state] !== undefined && <span className="phase-bar__note">{STEP_NOTE[state]}</span>}
            </span>
          </li>
        );
      })}
    </ol>
  );
}

/** Where the finding stands, as a sentence: what was done, and what happens next. */
function standing(detail: FindingDetail): string {
  const { state, ticket, pull, decision } = detail;
  const pullName = pull === null ? "" : `${repoName(pull.repo)} #${pull.number}`;
  if (state === "new") return "Nothing has been done about it yet. Make a ticket for Autopilot to fix it, or set it aside.";
  if (state === "ticket") {
    if (pull?.state === "merged") {
      return `Pull request ${pullName} was merged, and the scan after it still saw this finding. Send it again and Autopilot makes a new ticket.`;
    }
    if (ticket === null) return "It has a ticket.";
    if (ticket.status === null && ticket.sent === true) return `${ticket.key} was sent to Autopilot.`;
    if (ticket.status === null) return `${ticket.key} is its ticket. It is not with Autopilot: a person has it, or nobody has started it.`;
    if (ticket.status === "agent_working") return `Autopilot is working on ${ticket.key}.`;
    if (ticket.status === "needs_you") return `${ticket.key} is with Autopilot, and waits on you.`;
    if (ticket.status === "queued") return `${ticket.key} is with Autopilot, and waits for its run.`;
    if (ticket.status === "blocked" || ticket.status === "failed") return `Autopilot's run on ${ticket.key} stopped. The ticket's page says why.`;
    if (ticket.status === "done") return `${ticket.key} was closed as done, with no pull request merged. The next scan says whether the finding is gone.`;
    return `${ticket.key} is its ticket.`;
  }
  if (state === "fixing") {
    return pull?.state === "merged"
      ? `${pullName} is merged. The next scan of ${repoName(detail.repo)} says whether the finding is gone.`
      : `${pullName} is open. Once it is merged and a scan no longer sees the finding, it reads Fixed.`;
  }
  if (state === "fixed") return `Fixed and verified: a scan ${dayWords(detail.stateAt)} no longer saw it.`;
  const who = decision?.by ?? "someone";
  if (state === "accepted") {
    const until = detail.acceptedUntil ?? decision?.until ?? null;
    return until === null
      ? `The risk was accepted by ${who}.`
      : `The risk is accepted until ${dayText(until)}, by ${who}. The day after, it is new again.`;
  }
  return `Marked as not a problem by ${who}. Scans go on seeing it, and it stays set aside.`;
}

/** What can be done about a CVE in a base image, said under where it stands while nothing has been done. */
function baseFixWords(base: FindingBase, fixed: string | null): string {
  if (base.fix === "upgrade")
    return `The distribution has fixed it${fixed === null ? "" : ` in ${fixed}`}; the base's newest build does not have that yet. Autopilot's fix upgrades the package in the Dockerfile.`;
  if (base.fix === "move-pin") return `Today's build of ${base.image} no longer has it. Autopilot's fix moves the Dockerfile's pin to that build.`;
  return `No newer build of ${base.image} fixes it yet. Accept the risk, or start a fix: Autopilot then looks for a newer line of the same base that fixes it, and says in the pull request what it chose.`;
}

const dayWords = (iso: string): string => `on ${dayText(iso.slice(0, 10))}`;

/** A file's lines as the scan read them, with their numbers; the line the finding is on stands out. */
function Lines({ evidence }: { evidence: FindingEvidence }) {
  if (evidence.lines === null || evidence.lines.length === 0) return null;
  return (
    <pre className="sec-lines" aria-label={`${placeText(evidence.place)}, as it was scanned`}>
      <code>
        {evidence.lines.map((line) => (
          <span key={line.n} className="sec-lines__line" data-hit={line.hit ? "" : undefined}>
            <span className="sec-lines__n" aria-hidden="true">
              {line.n}
            </span>
            <span className="sec-lines__text">
              {line.hit && <span className="visually-hidden">The finding is on this line: </span>}
              {line.text}
            </span>
          </span>
        ))}
      </code>
    </pre>
  );
}

/** The form under Accept the risk and Not a problem: a reason, and for an accepted risk the day it holds until. */
function SetAside({
  kind,
  now,
  busy,
  failed,
  onSend,
  onCancel,
}: {
  kind: "accepted" | "dismissed";
  now: number;
  busy: boolean;
  failed: string | null;
  onSend(request: FindingStateRequest): void;
  onCancel(): void;
}) {
  const ids = useId();
  const today = todayUtc(now);
  const [until, setUntil] = useState(() => dayAfter(now, ACCEPT_DAYS));
  const [reason, setReason] = useState("");
  const [wrong, setWrong] = useState<string | null>(null);
  const first = useRef<HTMLTextAreaElement>(null);
  useEffect(() => first.current?.focus(), []);

  const submit = (event: FormEvent) => {
    event.preventDefault();
    if (busy) return;
    const checked = checkFindingState(kind === "accepted" ? { state: kind, until, reason } : { state: kind, reason }, today);
    if (!checked.ok) {
      setWrong(checked.why);
      return;
    }
    setWrong(null);
    onSend(checked.value);
  };
  return (
    <form className="sec-aside" onSubmit={submit} noValidate>
      <h3 className="sec-aside__title">{kind === "accepted" ? "Accept the risk" : "Not a problem"}</h3>
      <p className="caption">
        {kind === "accepted"
          ? "The finding stays, and stops counting as open until the day you pick. The day after, it is new again. No ticket is made."
          : "For a finding that is wrong, or that cannot be reached here. It stops counting as open, and stays set aside while scans go on seeing it."}
      </p>
      {kind === "accepted" && (
        <div className="field sec-aside__day">
          <label className="field__label" htmlFor={`${ids}-until`}>
            Until
          </label>
          <input
            id={`${ids}-until`}
            className="field__input"
            type="date"
            min={today}
            max={lastAcceptDay(today)}
            value={until}
            aria-describedby={`${ids}-until-hint`}
            onChange={(event) => setUntil(event.target.value)}
          />
          <span className="field__hint" id={`${ids}-until-hint`}>
            A year from today at most. The day is a UTC day.
          </span>
        </div>
      )}
      <div className="field">
        <label className="field__label" htmlFor={`${ids}-reason`}>
          Why
        </label>
        <CountedText
          id={`${ids}-reason`}
          ref={first}
          className="field__input sec-aside__reason"
          rows={3}
          max={REASON_MAX}
          value={reason}
          aria-describedby={`${ids}-reason-hint`}
          onText={setReason}
        />
        <span className="field__hint" id={`${ids}-reason-hint`}>
          Kept with the finding and shown in its history, with your name.
        </span>
      </div>
      {(wrong ?? failed) !== null && (
        <p className="sec-aside__error" role="alert">
          {wrong ?? `Not saved. ${failed}`}
        </p>
      )}
      <div className="sec-actions">
        <Button variant="primary" type="submit" disabled={busy}>
          {busy ? "Saving" : kind === "accepted" ? "Accept the risk" : "Mark as not a problem"}
        </Button>
        <Button variant="ghost" disabled={busy} onClick={onCancel}>
          Cancel
        </Button>
      </div>
    </form>
  );
}

/** A CVE in a base image: the base, the build that was read, and today's build of its tag when that is another. */
function BaseFacts({ base }: { base: FindingBase }) {
  return (
    <>
      <dt>Base image</dt>
      <dd className="sec-path-full">{base.image}</dd>
      <dt>Platform</dt>
      <dd>{base.platform}</dd>
      <dt>Build read</dt>
      <dd>
        <span className="sec-sha">{base.digest}</span>
        <span className="caption">{base.pinned ? " · pinned in the Dockerfile" : " · today's build of the tag, not pinned"}</span>
      </dd>
      {base.latest !== null && base.latest !== base.digest && (
        <>
          <dt>Today's build</dt>
          <dd className="sec-sha">{base.latest}</dd>
        </>
      )}
      <dt>Fix in this base</dt>
      <dd>
        {base.fix === "move-pin"
          ? "Moving the pin to today's build fixes it"
          : base.fix === "upgrade"
            ? "Upgrading the package in the Dockerfile fixes it"
            : NO_BASE_FIX}
      </dd>
    </>
  );
}

type Busy = null | "ticket" | "start" | "state" | "reopen";

function FindingView({
  detail,
  error,
  loading,
  reload,
  onAnswer,
}: {
  detail: FindingDetail;
  error: string | null;
  loading: boolean;
  reload: () => void;
  /** The server answered an action with the finding as it is now. */
  onAnswer(answer: FindingDetail): void;
}) {
  const now = useNow();
  const cache = useResourceCache();
  const [busy, setBusy] = useState<Busy>(null);
  const [form, setForm] = useState<null | "accepted" | "dismissed">(null);
  const [formFailed, setFormFailed] = useState<string | null>(null);
  const [news, setNews] = useState<{ tone: "done" | "failed"; text: string } | null>(null);

  // After Create and start: the wait every screen starts for a run that was sent for
  // (runStarts in screens/waits.ts). While it goes, everything on screen, this finding among it,
  // is read again until the run shows; Watch live leads at once to the run page, which waits too.
  const actions = useActions();
  const [sent, setSent] = useState<{ at: number; key: string } | null>(null);
  const wait = useWait(sent?.key ?? null, "run");
  const runShows = sent !== null && (detail.ticket?.status === "agent_working" || detail.pull !== null);
  const waiting = sent !== null && wait !== null && !wait.late && !runShows;

  const took = (answer: FindingDetail) => {
    findingChanged(cache, rowOf(detail), rowOf(answer));
    onAnswer(answer);
  };
  const ticket = (start: boolean) => {
    setBusy(start ? "start" : "ticket");
    setNews(null);
    makeTicket(detail.id, start).then(
      (result) => {
        setBusy(null);
        setForm(null);
        const key = result.finding.ticket?.key ?? "The ticket";
        if (start && result.started) {
          const at = Date.now();
          setSent({ at, key });
          actions.wait(runStarts(key, { since: at }));
          setNews({ tone: "done", text: `${key} is made and sent to Autopilot, which starts on it.` });
        } else if (start) {
          setNews({ tone: "failed", text: `${key} is made, but it was not started. ${result.notStarted ?? ""}`.trim() });
        } else {
          setNews({ tone: "done", text: `${key} is made. It is not started: Start sends it to Autopilot when you want it worked on.` });
        }
        took(result.finding);
      },
      (cause: unknown) => {
        if (cause instanceof SignedOutError) return;
        setBusy(null);
        setNews({ tone: "failed", text: `No ticket was made. ${failureWords(cause)}` });
      },
    );
  };
  const setState = (request: FindingStateRequest, doing: "state" | "reopen") => {
    setBusy(doing);
    setFormFailed(null);
    setNews(null);
    setFindingState(detail.id, request).then(
      (answer) => {
        setBusy(null);
        setForm(null);
        setNews({
          tone: "done",
          text:
            request.state === "accepted"
              ? `The risk is accepted until ${dayText(request.until)}.`
              : request.state === "dismissed"
                ? "Marked as not a problem."
                : "It is new again.",
        });
        took(answer);
      },
      (cause: unknown) => {
        if (cause instanceof SignedOutError) return;
        setBusy(null);
        if (doing === "state") setFormFailed(failureWords(cause));
        else setNews({ tone: "failed", text: `It was not reopened. ${failureWords(cause)}` });
      },
    );
  };

  const { can } = detail;
  const idle = busy === null;
  const lead = leadName(detail);
  const others = otherNames(detail);
  const withAutopilot = detail.ticket !== null && (detail.ticket.status !== null || detail.ticket.sent === true);
  const ticketPage = detail.ticket !== null && withAutopilot && isReady(PATHS.feature) ? pathTo(PATHS.feature, { key: detail.ticket.key }) : null;
  const watchPath = waiting && sent !== null && isReady(PATHS.run) ? sentPath(sent.key, sent.at) : null;
  // A ticket that was only made: Start opens the Send sheet for it, which asks before anything starts.
  const startKey =
    detail.state === "ticket" && detail.ticket !== null && !withAutopilot && !waiting && isReady(PATHS.run)
      ? detail.ticket.key
      : null;
  const secret = detail.kind === "secret";

  return (
    <>
      <BackLink />
      <PageHeader
        title={detail.title}
        meta={
          <>
            <SeverityCell severity={detail.severity} score={detail.score} />
            {detail.exploited === true && <ExploitedMark />}
            {detail.base?.fix === "none" && <NoBaseFixMark variant="pill" />}
            <StateMark state={detail.state} working={detail.ticket?.status === "agent_working"} />
            <span className="caption">
              <DataAge at={detail.generatedAt} failed={error !== null} />
            </span>
          </>
        }
      >
        <Button variant="ghost" icon={<RefreshIcon />} disabled={loading} onClick={reload}>
          {loading ? "Refreshing" : "Refresh"}
        </Button>
      </PageHeader>
      <div className="sec-finding">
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

        <Card title="Where it stands" tone={detail.state === "new" ? "tint" : "plain"}>
          <Steps detail={detail} />
          <p className="sec-standing">{standing(detail)}</p>
          {detail.base !== undefined && detail.state === "new" && <p className="caption">{baseFixWords(detail.base, detail.package?.fixed ?? null)}</p>}
          {detail.decision !== null && (detail.state === "accepted" || detail.state === "dismissed") && (
            <p className="sec-reason">
              <span className="caption">The reason given: </span>
              {detail.decision.reason}
            </p>
          )}
          {(detail.ticket !== null || detail.pull !== null) && (
            <ul className="sec-refs">
              {detail.ticket !== null && (
                <li className="sec-refs__item">
                  <span className="caption">Ticket</span>
                  {ticketPage !== null ? (
                    <Link className="text-link sec-strong" href={ticketPage}>
                      {detail.ticket.key}
                    </Link>
                  ) : (
                    <span className="sec-strong">
                      <ExternalLink href={detail.ticket.url}>{detail.ticket.key}</ExternalLink>
                    </span>
                  )}
                  {detail.ticket.status !== null ? (
                    <StatusPill status={detail.ticket.status} variant="dot" />
                  ) : (
                    <span className="caption">{withAutopilot ? "Sent to Autopilot" : "Not with Autopilot"}</span>
                  )}
                  {ticketPage !== null && <ExternalLink href={detail.ticket.url}>Open in Linear</ExternalLink>}
                </li>
              )}
              {detail.pull !== null && (
                <li className="sec-refs__item">
                  <span className="caption">Pull request</span>
                  <span className="sec-strong">
                    <ExternalLink href={detail.pull.url}>
                      {repoName(detail.pull.repo)} #{detail.pull.number}
                    </ExternalLink>
                  </span>
                  <StatusMark
                    tone={detail.pull.state === "open" ? "primary" : detail.pull.state === "merged" ? "completed" : "archived"}
                    label={detail.pull.state === "open" ? "Open" : detail.pull.state === "merged" ? "Merged" : "Closed"}
                  />
                </li>
              )}
            </ul>
          )}
          {form === null ? (
            (can.start || can.ticket || can.accept || can.dismiss || can.reopen || watchPath !== null || startKey !== null) && (
              <div className="sec-actions">
                {watchPath !== null && (
                  <ButtonLink variant="primary" {...routeTo(watchPath)}>
                    Watch live
                  </ButtonLink>
                )}
                {startKey !== null && <SendLink ticketKey={startKey} primary />}
                {can.start && (
                  <Button variant="primary" icon={<SparkIcon />} disabled={!idle} onClick={() => ticket(true)}>
                    {busy === "start" ? "Creating and starting" : "Create and start"}
                  </Button>
                )}
                {can.ticket && (
                  <Button variant="secondary" disabled={!idle} onClick={() => ticket(false)}>
                    {busy === "ticket" ? "Creating the ticket" : "Create ticket"}
                  </Button>
                )}
                {can.accept && (
                  <Button variant="tertiary" disabled={!idle} onClick={() => setForm("accepted")}>
                    Accept the risk
                  </Button>
                )}
                {can.dismiss && (
                  <Button variant="tertiary" disabled={!idle} onClick={() => setForm("dismissed")}>
                    Not a problem
                  </Button>
                )}
                {can.reopen && (
                  <Button variant="tertiary" disabled={!idle} onClick={() => setState({ state: "new" }, "reopen")}>
                    {busy === "reopen" ? "Reopening" : "Reopen"}
                  </Button>
                )}
              </div>
            )
          ) : (
            <SetAside
              key={form}
              kind={form}
              now={now}
              busy={busy === "state"}
              failed={formFailed}
              onSend={(request) => setState(request, "state")}
              onCancel={() => {
                setForm(null);
                setFormFailed(null);
              }}
            />
          )}
          {can.start && form === null && (
            <p className="caption">
              Create and start makes the ticket in Linear and sends it to Autopilot, which opens a pull request with the fix. Create
              ticket only makes it.
            </p>
          )}
          {can.whyNot !== null && <p className="caption">{can.whyNot}</p>}
          {can.settleWhyNot !== undefined && <p className="caption">{can.settleWhyNot}</p>}
        </Card>

        <div className="sec-finding__columns">
          <div className="sec-finding__main">
            <Card title="Why it matters here">
              <p className="sec-text">{detail.summary}</p>
              {detail.why !== null && <p className="sec-text">{detail.why}</p>}
            </Card>

            <Card
              title="Evidence"
              end={
                detail.commit !== null ? (
                  <p className="caption">
                    At commit <span className="sec-sha">{detail.commit.slice(0, 7)}</span>
                  </p>
                ) : undefined
              }
            >
              {detail.evidence.length === 0 && <p className="caption">The scan kept no place for this finding.</p>}
              {detail.evidence.map((evidence, index) => (
                <div key={`${placeText(evidence.place)} ${index}`} className="sec-evidence">
                  <p className="sec-evidence__place">
                    <span className="sec-path-full">
                      <ExternalLink href={evidence.place.url}>{placeText(evidence.place)}</ExternalLink>
                    </span>
                  </p>
                  {evidence.note !== null && <p className="sec-text">{evidence.note}</p>}
                  {!secret && <Lines evidence={evidence} />}
                </div>
              ))}
              {secret && (
                <p className="caption">
                  The secret's value is never kept or shown here: only where it is. Open the file to see it, and treat it as
                  leaked.
                </p>
              )}
            </Card>

            <Card title="How to fix it">
              {detail.fix.length === 0 ? (
                <p className="caption">No fix is known yet.</p>
              ) : (
                <ol className="sec-fix">
                  {detail.fix.map((step, index) => (
                    <li key={index} className="sec-fix__step">
                      <span className="sec-fix__n" aria-hidden="true">
                        {index + 1}
                      </span>
                      <div className="sec-fix__body">
                        <p className="sec-text">{step.text}</p>
                        {step.command !== null && <CodeBlock code={step.command} label="Command" />}
                      </div>
                    </li>
                  ))}
                </ol>
              )}
            </Card>
          </div>

          <div className="sec-finding__side">
            <Card title="Details">
              <dl className="sec-facts">
                {lead !== null && (
                  <>
                    <dt>{detail.cve !== null ? "CVE" : "Known as"}</dt>
                    <dd className="sec-strong">{lead}</dd>
                  </>
                )}
                {others.length > 0 && (
                  <>
                    <dt>Also known as</dt>
                    <dd>
                      {others.map((name, index) => (
                        <Fragment key={name}>
                          {index > 0 && ", "}
                          <span className="sec-name">{name}</span>
                        </Fragment>
                      ))}
                    </dd>
                  </>
                )}
                <dt>Severity</dt>
                <dd>
                  {severityLabel(detail.severity)}
                  {detail.score !== null && ` · CVSS ${scoreText(detail.score)}`}
                  {detail.vector !== null && <span className="caption sec-vector">{detail.vector}</span>}
                </dd>
                {detail.exploited !== null && (
                  <>
                    <dt>Known exploited</dt>
                    <dd>{detail.exploited ? "Yes, on CISA's list of exploited vulnerabilities" : "Not on CISA's list"}</dd>
                  </>
                )}
                {detail.epss !== undefined && (
                  <>
                    <dt>EPSS</dt>
                    <dd>{epssText(detail.epss)}</dd>
                  </>
                )}
                <dt>Kind</dt>
                <dd>{kindLabel(detail.kind)}</dd>
                {detail.base !== undefined && <BaseFacts base={detail.base} />}
                {detail.package !== null && (
                  <>
                    <dt>Package</dt>
                    <dd>
                      {detail.package.name}
                      <span className="caption"> · {detail.package.ecosystem}</span>
                    </dd>
                    <dt>Version found</dt>
                    <dd>{detail.package.found ?? "Not known"}</dd>
                    <dt>Fixed in</dt>
                    <dd>{detail.package.fixed ?? "No fixed version yet"}</dd>
                  </>
                )}
                <dt>Repository</dt>
                <dd>
                  <Link className="text-link" href={`${PATHS.security}?repo=${encodeURIComponent(detail.repo)}`}>
                    {detail.repo}
                  </Link>
                </dd>
                {detail.place !== null && (
                  <>
                    <dt>Place</dt>
                    <dd className="sec-path-full">
                      <ExternalLink href={detail.place.url}>{placeText(detail.place)}</ExternalLink>
                    </dd>
                  </>
                )}
                <dt>First seen</dt>
                <dd>{formatAgo(detail.firstSeenAt, now)}</dd>
                <dt>Last seen</dt>
                <dd>{formatAgo(detail.lastSeenAt, now)}</dd>
              </dl>
            </Card>

            <Card title="Reported by">
              <ul className="sec-reports">
                {detail.reports.map((report, index) => (
                  <li key={`${report.source.key} ${index}`} className="sec-reports__item">
                    <span className="sec-strong">{report.source.name}</span>
                    <span className="caption">
                      {report.ref !== null && (
                        <>
                          <ExternalLink href={report.url}>{report.ref}</ExternalLink>
                          {" · "}
                        </>
                      )}
                      {report.ref === null && report.url !== null && (
                        <>
                          <ExternalLink href={report.url}>Its report</ExternalLink>
                          {" · "}
                        </>
                      )}
                      {formatAgo(report.at, now)}
                    </span>
                  </li>
                ))}
              </ul>
            </Card>

            <Card title="History">
              <ol className="sec-history">
                {detail.history.map((event, index) => (
                  <li key={`${event.at} ${index}`} className="sec-history__item">
                    <span className="status" data-tone={eventTone(event.kind)}>
                      <span className="status__dot" aria-hidden="true" />
                    </span>
                    <div className="sec-history__body">
                      <p className="sec-history__text">
                        {event.url !== null ? <ExternalLink href={event.url}>{event.text}</ExternalLink> : event.text}
                      </p>
                      <p className="caption">
                        {event.by !== null && `${event.by} · `}
                        {formatAgo(event.at, now)}
                      </p>
                    </div>
                  </li>
                ))}
              </ol>
            </Card>

            {detail.links.length > 0 && (
              <Card title="Read more">
                <ul className="sec-links">
                  {detail.links.map((link) => (
                    <li key={link.url}>
                      <ExternalLink href={link.url}>{link.label}</ExternalLink>
                    </li>
                  ))}
                </ul>
              </Card>
            )}
          </div>
        </div>
      </div>
    </>
  );
}

/**
 * A finding's page: where it stands and what can be done about it, why it matters in this
 * repository, the evidence (never a secret's value), the exact steps that fix it, who reported
 * it, and its history from found to fixed and verified.
 */
export function FindingPage({ params }: { params: Params }) {
  const id = params.id ?? "";
  const { data, at, error, loading, reload } = useResource(findingKey(id), (signal) => getFinding(id, signal), {
    refreshMs: REFRESH_MS,
  });
  const cache = useResourceCache();
  // What an action here answered, until a newer read says so too.
  const [answered, setAnswered] = useState<{ id: string; data: FindingDetail; at: number } | null>(null);

  if (data !== null && isNotThere(data)) {
    return (
      <>
        <BackLink />
        <PageHeader title="Finding" />
        <NotThereYet />
      </>
    );
  }
  const newer = answered !== null && answered.id === id && (at === null || at <= answered.at) ? answered.data : null;
  const shown = newer ?? data;
  if (shown === null) {
    const gone = error === FINDING_GONE;
    return (
      <>
        <BackLink />
        <PageHeader title="Finding" />
        {error === null ? (
          <div className="sec-finding" aria-busy="true">
            <p className="visually-hidden" role="status">
              Loading the finding
            </p>
            <Card title="Where it stands">
              <div className="sec-skeleton" aria-hidden="true">
                <span className="skeleton" />
                <span className="skeleton" />
              </div>
            </Card>
          </div>
        ) : (
          <div className="card">
            <div className="card__body">
              <EmptyState
                role="alert"
                icon={<AlertIcon />}
                line={gone ? "No such finding" : "The request failed"}
                detail={gone ? "It is not in the list any more: a later scan may have replaced it." : `The finding could not be loaded. ${error}`}
                action={
                  gone ? (
                    <ButtonLink variant="tertiary" {...routeTo(PATHS.security)}>
                      Open Security
                    </ButtonLink>
                  ) : (
                    <Button variant="tertiary" onClick={reload}>
                      Retry
                    </Button>
                  )
                }
              />
            </div>
          </div>
        )}
      </>
    );
  }
  return (
    <FindingView
      key={id}
      detail={shown}
      error={error}
      loading={loading}
      reload={reload}
      onAnswer={(answer) => {
        const now = Date.now();
        cache?.put(findingKey(id), answer, now);
        setAnswered({ id, data: answer, at: now });
      }}
    />
  );
}
