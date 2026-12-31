import { useEffect, useId, useRef, useState, type FormEvent, type ReactNode } from "react";
import { ASK_LIMITS, OWN_READS, isRepoAsk, answerExcerpt, answerLength, checkAnswer, checkMessage, excerpt, readsFor, type AnswerReads } from "@autopilot/core/screens";
import type { Ask, AskAnswer, AskPlan, AskQuestion, PendingAsk, RunEvent } from "../../api/types";
import { ActorMark } from "../../components/ActorMark";
import { Avatar } from "../../components/Avatar";
import { Button } from "../../components/Button";
import { Card } from "../../components/Card";
import { CountedText } from "../../components/CountedText";
import { SparkIcon } from "../../components/icons";
import { getSaid } from "./api";
import { sinceText } from "./derive";
import { askedWords, skillWords, spanWords, waitWords } from "./transcript";
import { SignedOutError } from "../../api/client";
import { failureWords } from "../../api/resource";
import { useShell } from "../../shell/useShell";
import type { AnswerStep, MessagesState } from "./useRun";
import "./session.css";

/**
 * The session page's own parts: Claude's words and the person's, Claude's questions and plans
 * with their answers, the card that takes the answer, and the reply box. Everything in them
 * that came from the run is text, never markup.
 */

type QuestionsAsk = Extract<Ask, { kind: "questions" }>;

/** The header's chip: the skill Claude Code uses, with the spark of what the agent does. */
export function SkillChip({ skill, imported = false }: { skill: string; imported?: boolean }) {
  return (
    <span className="run-skill">
      <SparkIcon />
      {skillWords(skill, imported)}
    </span>
  );
}

/** Who said a line: the spark for Claude, the person's avatar for a person. */
function Mark({ who }: { who: "claude" | { login: string | null } }) {
  return (
    <span className="run-say__mark" data-who={who === "claude" ? "claude" : "person"}>
      {who === "claude" ? <ActorMark actor="agent" labelled={false} /> : <Avatar name={who.login} size="small" />}
    </span>
  );
}

function When({ event, from }: { event: RunEvent; from: string }) {
  return (
    <time className="run-event__time" dateTime={event.ts}>
      {sinceText(from, event.ts)}
    </time>
  );
}

/** What Claude said between its steps, in its own words. */
export function ClaudeSays({ event, from }: { event: RunEvent; from: string }) {
  return (
    <li className="run-event run-say" data-kind="note">
      <Mark who="claude" />
      <div className="run-event__body">
        <p className="run-say__words">
          <span className="visually-hidden">Claude: </span>
          {event.note !== undefined && event.note !== "" ? event.note : event.title}
        </p>
      </div>
      <When event={event} from={from} />
    </li>
  );
}

/** A line a person wrote or answered: their avatar, who, and what. `who` null is the person here. */
export function PersonSays({
  who,
  heading,
  children,
  status,
  event,
  from,
}: {
  who: string | null;
  heading: string;
  children?: ReactNode;
  /** How it stands, for a line sent from this page. */
  status?: string;
  event?: RunEvent;
  from: string;
}) {
  return (
    <li className="run-event run-say" data-kind="person">
      <Mark who={{ login: who }} />
      <div className="run-event__body">
        <p className="run-say__head">{heading}</p>
        {children}
        {status !== undefined && (
          <p className="run-say__status" role="status">
            {status}
          </p>
        )}
      </div>
      {event !== undefined && <When event={event} from={from} />}
    </li>
  );
}

/** The person's message, as the session shows it. */
export function MessageSaid({ event, from }: { event: RunEvent; from: string }) {
  const text = event.note !== undefined && event.note !== "" ? event.note : event.title;
  const lines = [{ question: null, answer: text }];
  return (
    <PersonSays who={event.by ?? null} heading={event.by ?? "Someone"} event={event} from={from}>
      {event.whole !== undefined && event.msg !== undefined ? (
        <Shortened
          short={lines}
          chars={event.whole}
          whole={async () => {
            const said = await getSaid(event.runId, { message: event.msg ?? 0 });
            return said.kind === "message" ? [{ question: null, answer: said.message.text }] : lines;
          }}
        />
      ) : (
        <Lines lines={lines} />
      )}
    </PersonSays>
  );
}


/** One question with what was picked for it, for an answer as it reads back. */
interface AnswerLine {
  question: string | null;
  answer: string;
}

/** An answer this page sent, in lines: one per question, or the plan's verdict. */
function linesOf(ask: Ask, answer: AskAnswer): AnswerLine[] {
  if (answer.kind === "plan" || ask.kind !== "questions") {
    return answer.kind === "plan" && !answer.approved ? [{ question: null, answer: answer.feedback }] : [];
  }
  return answer.answers.map((one, index) => ({
    question: ask.questions.length > 1 ? (ask.questions[index]?.question ?? null) : null,
    answer: [one.picked.join(", "), one.own ?? ""].filter((part) => part !== "").join(" · "),
  }));
}

/**
 * An answer event's few words, in lines. The worker writes them as answerSummary does: one
 * line per question, or "Approved the plan", or "Asked for changes: …".
 */
function eventLines(ask: Ask | null, note: string): { plan: "approved" | "changes" | null; lines: AnswerLine[] } {
  if (ask?.kind === "plan" || (ask === null && /^(?:Approved the plan|Asked for changes: )/.test(note))) {
    if (note.startsWith("Asked for changes: ")) {
      return { plan: "changes", lines: [{ question: null, answer: note.slice("Asked for changes: ".length) }] };
    }
    return { plan: note.startsWith("Approved the plan") ? "approved" : null, lines: note === "" ? [] : [{ question: null, answer: note }] };
  }
  const parts = note.split("\n");
  const questions = ask?.kind === "questions" ? ask.questions : [];
  if (questions.length > 1 && parts.length === questions.length) {
    return { plan: null, lines: parts.map((answer, index) => ({ question: questions[index]?.question ?? null, answer })) };
  }
  return { plan: null, lines: note === "" ? [] : [{ question: null, answer: note }] };
}

function Lines({ lines }: { lines: AnswerLine[] }) {
  if (lines.length === 0) return null;
  if (lines.every((line) => line.question === null)) {
    return (
      <>
        {lines.map((line, index) => (
          <p key={index} className="run-say__words">
            {line.answer}
          </p>
        ))}
      </>
    );
  }
  return (
    <dl className="run-answer">
      {lines.map((line, index) => (
        <div key={index} className="run-answer__one">
          <dt>{line.question}</dt>
          <dd>{line.answer}</dd>
        </div>
      ))}
    </dl>
  );
}

/**
 * An answer Autopilot gave by itself, by a switch in Settings, Runs: the agent's spark, never a
 * person's avatar, and words that say nobody was asked.
 */
function AutoSaid({ event, ask, from }: { event: RunEvent; ask: Ask | null; from: string }) {
  const plan = ask?.kind === "plan" || event.verdict !== undefined;
  const { lines } = eventLines(ask, event.note ?? "");
  return (
    <li className="run-event run-say" data-kind="auto">
      <Mark who="claude" />
      <div className="run-event__body">
        <p className="run-say__head">{plan ? AUTO_APPROVED_WORDS : AUTO_ANSWERED_WORDS}</p>
        {!plan && <Lines lines={lines} />}
        <p className="run-say__status">{plan ? AUTO_APPROVED_WHY : AUTO_ANSWERED_WHY}</p>
      </div>
      <When event={event} from={from} />
    </li>
  );
}

/** What the run page says of an answer Autopilot gave by itself. */
export const AUTO_APPROVED_WORDS = "Autopilot approved the plan";
export const AUTO_APPROVED_WHY = "Approved once Codex had reviewed it, as Settings, Runs says. Nobody was asked.";
export const AUTO_ANSWERED_WORDS = "Autopilot took Claude's recommended answers";
export const AUTO_ANSWERED_WHY = "Claude recommended these, and Settings, Runs lets Autopilot take them. Nobody was asked.";

/** An answer as the session's answer event shows it: who, and what they picked or said. */
export function AnswerSaid({ event, ask, from }: { event: RunEvent; ask: Ask | null; from: string }) {
  if (event.auto === true) return <AutoSaid event={event} ask={ask} from={from} />;
  const by = event.by ?? "Someone";
  const { plan, lines } = eventLines(ask, event.note ?? "");
  const heading =
    plan === "approved" ? `${by} approved the plan` : plan === "changes" ? `${by} asked for changes to the plan` : `${by} answered`;
  const shown = plan === "approved" ? [] : lines;
  return (
    <PersonSays who={event.by ?? null} heading={heading} event={event} from={from}>
      {event.whole !== undefined && event.askId !== undefined && shown.length > 0 ? (
        <Shortened
          short={shown}
          chars={event.whole}
          whole={async () => {
            const said = await getSaid(event.runId, { ask: event.askId ?? "" });
            return said.kind === "answer" ? wholeLines(ask, said.record.answer) : shown;
          }}
        />
      ) : (
        <Lines lines={shown} />
      )}
    </PersonSays>
  );
}

/** An answer's lines in full: with its questions when the ask is at hand, or each answer alone. */
function wholeLines(ask: Ask | null, answer: AskAnswer): AnswerLine[] {
  if (ask !== null) return linesOf(ask, answer);
  if (answer.kind === "plan") return answer.approved ? [] : [{ question: null, answer: answer.feedback }];
  return answer.answers.map((one) => ({
    question: null,
    answer: [one.picked.join(", "), one.own ?? ""].filter((part) => part !== "").join(" · "),
  }));
}

/** The most of a person's words a page shows before Show all, in characters: as an event's note carries them. */
export const SHOWN_CHARS = 1_500;

/**
 * A text at hand that may be long, such as a post in the ticket's thread: its start, with Show
 * all and Show less. A short one is shown as it is.
 */
export function LongText({ text, className }: { text: string; className: string }) {
  const [all, setAll] = useState(false);
  const allId = useId();
  if (text.length <= SHOWN_CHARS) return <p className={className}>{text}</p>;
  return (
    <>
      {all ? (
        <div id={allId} className="run-said__all" tabIndex={0} role="region" aria-label="The whole text">
          <p className={className}>{text}</p>
        </div>
      ) : (
        <p className={className}>{excerpt(text, SHOWN_CHARS)}</p>
      )}
      <ShowAll all={all} allId={allId} chars={text.length} onClick={() => setAll(!all)} />
    </>
  );
}

/** The button under a shortened text, and how long the whole is. */
function ShowAll({ all, allId, chars, loading = false, onClick }: { all: boolean; allId: string; chars: number; loading?: boolean; onClick: () => void }) {
  return (
    <p className="run-said__more">
      <Button
        variant="tertiary"
        size="compact"
        aria-expanded={all}
        aria-controls={all ? allId : undefined}
        aria-disabled={loading || undefined}
        onClick={onClick}
      >
        {all ? "Show less" : loading ? "Getting all of it" : "Show all"}
      </Button>
      <span className="caption">{`${chars.toLocaleString("en-US")} characters in all`}</span>
    </p>
  );
}

type WholeStep = { step: "short" } | { step: "loading" } | { step: "all"; lines: AnswerLine[] } | { step: "failed"; message: string };

/**
 * A long answer or message, shortened, with Show all: the whole, from the bucket or at hand,
 * in a box of its own that scrolls; and Show less.
 */
function Shortened({ short, chars, whole }: { short: AnswerLine[]; chars: number; whole: () => Promise<AnswerLine[]> }) {
  const [now, setNow] = useState<WholeStep>({ step: "short" });
  const allId = useId();
  const all = now.step === "all";
  const loading = now.step === "loading";
  const open = () => {
    if (loading) return;
    setNow({ step: "loading" });
    whole().then(
      (lines) => setNow({ step: "all", lines }),
      (cause: unknown) => {
        if (cause instanceof SignedOutError) return;
        setNow({ step: "failed", message: failureWords(cause) });
      },
    );
  };
  return (
    <>
      {all ? (
        <div id={allId} className="run-said__all" tabIndex={0} role="region" aria-label="The whole text">
          <Lines lines={now.lines} />
        </div>
      ) : (
        <Lines lines={short} />
      )}
      <ShowAll all={all} allId={allId} chars={chars} loading={loading} onClick={() => (all ? setNow({ step: "short" }) : open())} />
      {now.step === "failed" && (
        <p className="ask-form__problem" role="alert">
          {`It could not be shown: ${now.message}`}
        </p>
      )}
    </>
  );
}

/**
 * The answer this page sent, shown at once: on its way, then taken, until the session's own
 * answer event comes in its place.
 */
export function AnswerSent({
  ask,
  answer,
  sending,
  resumes = false,
  from,
}: {
  ask: Ask;
  answer: AskAnswer;
  sending: boolean;
  /** The run was over: the answer starts the ticket's next run, which picks the session back up. */
  resumes?: boolean;
  from: string;
}) {
  const heading =
    answer.kind === "plan" ? (answer.approved ? "You approved the plan" : "You asked for changes to the plan") : "You answered";
  return (
    <PersonSays
      who={null}
      heading={heading}
      status={sending ? "Sending" : resumes ? RESUMES_WORDS : "Sent. Claude carries on from here."}
      from={from}
    >
      {answerLength(answer) > SHOWN_CHARS ? (
        <Shortened
          short={eventLines(ask, answerExcerpt(ask, answer, SHOWN_CHARS).note).lines}
          chars={answerLength(answer)}
          whole={async () => linesOf(ask, answer)}
        />
      ) : (
        <Lines lines={linesOf(ask, answer)} />
      )}
    </PersonSays>
  );
}

/** Codex's look at a plan before it reached the person. */
function Review({ review }: { review: NonNullable<AskPlan["review"]> }) {
  const note = review.note ?? "";
  const lead =
    review.verdict === "approved"
      ? "Codex approved this plan."
      : review.verdict === "changes"
        ? "Codex still had concerns about this plan."
        : "Codex found a problem with this plan.";
  return (
    <div className="ask-plan__review" data-verdict={review.verdict}>
      <p className="ask-plan__verdict">{lead}</p>
      {note !== "" && <p className="ask-plan__note">{note}</p>}
    </div>
  );
}

/** A plan: its summary, its numbered steps, what is true when it is done, and Codex's word. */
function PlanText({ plan }: { plan: AskPlan }) {
  return (
    <div className="ask-plan">
      <p className="ask-plan__summary">{plan.summary}</p>
      <ol className="ask-plan__steps">
        {plan.steps.map((step, index) => (
          <li key={index}>{step}</li>
        ))}
      </ol>
      {plan.doneWhen !== undefined && (
        <p className="ask-plan__done">
          <span className="ask-plan__label">Done when </span>
          {plan.doneWhen}
        </p>
      )}
      {plan.review !== undefined && <Review review={plan.review} />}
    </div>
  );
}

/** Claude's questions as they read back, with the options it gave. */
function QuestionsText({ questions }: { questions: AskQuestion[] }) {
  return (
    <ol className="run-asked">
      {questions.map((question, index) => (
        <li key={index} className="run-asked__one">
          <p className="run-asked__question">
            {question.header !== undefined && <span className="ask-tag">{question.header}</span>}
            {question.question}
          </p>
          <p className="run-asked__options">
            {question.options.map((option, at) => (
              <span key={option.label}>
                {at > 0 && " · "}
                {option.label}
                {option.recommended === true && <span className="ask-recommended"> (Recommended)</span>}
              </span>
            ))}
          </p>
        </li>
      ))}
    </ol>
  );
}

/**
 * A question or plan of Claude's that is not waiting on the person now: answered, or no longer
 * asked. `note` says why it was not answered here, when it was not. A plan Autopilot approved by
 * itself (`byAutopilot`) asked nobody's OK, and is headed so.
 */
export function AskSaid({
  ask,
  event,
  from,
  note,
  reviewer = false,
  byAutopilot = false,
}: {
  ask: Ask;
  event: RunEvent;
  from: string;
  note?: string;
  reviewer?: boolean;
  byAutopilot?: boolean;
}) {
  const heading =
    ask.kind === "plan"
      ? byAutopilot
        ? "Claude's plan"
        : reviewer
        ? "Claude's plan, for the ticket's person's OK"
        : "Claude's plan, for your OK"
      : ask.questions.length === 1
        ? "Claude asked"
        : `Claude asked ${ask.questions.length} questions`;
  return (
    <li className="run-event run-say" data-kind="ask">
      <Mark who="claude" />
      <div className="run-event__body">
        <p className="run-say__head">{heading}</p>
        {ask.kind === "plan" ? <PlanText plan={ask.plan} /> : <QuestionsText questions={ask.questions} />}
        {note !== undefined && <p className="run-say__status">{note}</p>}
      </div>
      <When event={event} from={from} />
    </li>
  );
}

/** The person's choices for each question, as the form holds them. */
interface Picks {
  picked: string[][];
  own: string[];
}

function QuestionsForm({
  ask,
  sending,
  failed,
  onSend,
  parked = false,
  reads = OWN_READS,
}: {
  ask: QuestionsAsk;
  sending: boolean;
  failed: string | null;
  onSend: (answer: AskAnswer) => void;
  /** The run left the question for later: the answer starts a new run. */
  parked?: boolean;
  /** What the answer is held to: what the waiting run reads (readsFor). */
  reads?: AnswerReads;
}) {
  const id = useId();
  const [picks, setPicks] = useState<Picks>(() => ({ picked: ask.questions.map(() => []), own: ask.questions.map(() => "") }));
  const [problem, setProblem] = useState<string | null>(null);

  const pick = (index: number, label: string, many: boolean, on: boolean) => {
    setProblem(null);
    setPicks((was) => ({
      ...was,
      picked: was.picked.map((list, at) => {
        if (at !== index) return list;
        if (!many) return [label];
        return on ? [...list.filter((one) => one !== label), label] : list.filter((one) => one !== label);
      }),
    }));
  };
  const write = (index: number, text: string) => {
    setProblem(null);
    setPicks((was) => ({ ...was, own: was.own.map((one, at) => (at === index ? text : one)) }));
  };
  const submit = (event: FormEvent) => {
    event.preventDefault();
    if (sending) return;
    const answers = ask.questions.map((_, index) => ({ picked: picks.picked[index] ?? [], own: picks.own[index] ?? "" }));
    // The server checks it too, against the same rules: here the person hears at once.
    const checked = checkAnswer({ kind: "questions", answers }, ask, reads);
    if (!checked.ok) {
      setProblem(checked.why);
      return;
    }
    onSend(checked.value);
  };
  const said = problem ?? failed;

  return (
    <form className="ask-form" onSubmit={submit} noValidate>
      {ask.questions.map((question, index) => {
        const many = question.multiSelect === true;
        return (
          <fieldset key={index} className="ask-question">
            <legend className="ask-question__legend">
              {question.header !== undefined && <span className="ask-tag">{question.header}</span>}
              <span>{question.question}</span>
            </legend>
            {many && <p className="caption">Pick as many as fit.</p>}
            <div className="ask-options">
              {question.options.map((option, at) => {
                const optionId = `${id}-${index}-${at}`;
                const on = picks.picked[index]?.includes(option.label) ?? false;
                return (
                  <label key={option.label} className="ask-option" data-on={on ? "" : undefined}>
                    <input
                      type={many ? "checkbox" : "radio"}
                      className="ask-option__input"
                      name={`${id}-${index}`}
                      checked={on}
                      aria-labelledby={`${optionId}-label`}
                      aria-describedby={option.description === undefined ? undefined : `${optionId}-about`}
                      onChange={(event) => pick(index, option.label, many, event.target.checked)}
                    />
                    <span className="ask-option__text">
                      <span id={`${optionId}-label`} className="ask-option__label">
                        {option.label}
                        {option.recommended === true && (
                          <>
                            <span className="visually-hidden">,</span>{" "}
                            <span className="ask-tag ask-option__recommended">Recommended</span>
                          </>
                        )}
                      </span>
                      {option.description !== undefined && (
                        <span id={`${optionId}-about`} className="ask-option__about">
                          {option.description}
                        </span>
                      )}
                    </span>
                  </label>
                );
              })}
            </div>
            <div className="ask-own">
              <label htmlFor={`${id}-${index}-own`}>Or answer in your own words</label>
              <CountedText
                id={`${id}-${index}-own`}
                className="ask-own__input"
                rows={2}
                max={reads.own}
                files
                value={picks.own[index] ?? ""}
                onText={(text) => write(index, text)}
              />
            </div>
          </fieldset>
        );
      })}
      {said !== null && (
        <p className="ask-form__problem" role="alert">
          {said}
        </p>
      )}
      <div className="ask-form__actions">
        {/* While it goes, the button keeps the focus: it waits, and says so. */}
        <Button type="submit" variant="primary" size="medium" aria-disabled={sending || undefined}>
          {sending ? "Sending" : "Send answer"}
        </Button>
        <span className="caption">
          {isRepoAsk(ask)
            ? "The repository check starts again with your pick the moment you answer."
            : parked
              ? "A new run picks the session back up the moment you answer."
              : "Claude carries on from here the moment you answer."}
        </span>
      </div>
    </form>
  );
}

function PlanForm({
  ask,
  sending,
  failed,
  onSend,
  reads = OWN_READS,
}: {
  ask: Extract<Ask, { kind: "plan" }>;
  sending: boolean;
  failed: string | null;
  onSend: (answer: AskAnswer) => void;
  /** What the answer is held to: what the waiting run reads (readsFor). */
  reads?: AnswerReads;
}) {
  const fieldId = useId();
  const [changing, setChanging] = useState(false);
  const [feedback, setFeedback] = useState("");
  const [problem, setProblem] = useState<string | null>(null);
  const box = useRef<HTMLDivElement>(null);
  const was = useRef(changing);
  useEffect(() => {
    // Into the words when they are asked for; back to Change the plan when they are not.
    if (changing && !was.current) box.current?.querySelector("textarea")?.focus();
    if (!changing && was.current) box.current?.querySelector<HTMLButtonElement>("[data-change]")?.focus();
    was.current = changing;
  }, [changing]);

  const approve = () => {
    if (!sending) onSend({ kind: "plan", approved: true });
  };
  const submit = (event: FormEvent) => {
    event.preventDefault();
    if (sending) return;
    const checked = checkAnswer({ kind: "plan", approved: false, feedback }, ask, reads);
    if (!checked.ok) {
      setProblem(checked.why);
      return;
    }
    onSend(checked.value);
  };
  const said = problem ?? failed;

  return (
    <div className="ask-form" ref={box}>
      <PlanText plan={ask.plan} />
      {changing ? (
        <form className="ask-change" onSubmit={submit} noValidate>
          <label className="ask-own" htmlFor={fieldId}>
            What should change?
          </label>
          <CountedText
            id={fieldId}
            className="ask-change__text"
            rows={3}
            required
            max={reads.feedback}
            files
            placeholder="Claude changes the plan and asks again."
            value={feedback}
            onText={(text) => {
              setProblem(null);
              setFeedback(text);
            }}
          />
          {said !== null && (
            <p className="ask-form__problem" role="alert">
              {said}
            </p>
          )}
          <div className="ask-form__actions">
            <Button type="submit" variant="primary" size="medium" aria-disabled={sending || undefined}>
              {sending ? "Sending" : "Send the changes"}
            </Button>
            <Button variant="ghost" size="medium" onClick={() => setChanging(false)}>
              Keep the plan
            </Button>
          </div>
        </form>
      ) : (
        <>
          {said !== null && (
            <p className="ask-form__problem" role="alert">
              {said}
            </p>
          )}
          <div className="ask-form__actions">
            <Button variant="primary" size="medium" aria-disabled={sending || undefined} onClick={approve}>
              {sending ? "Sending" : "Approve and start coding"}
            </Button>
            <Button variant="tertiary" size="medium" data-change="" onClick={() => setChanging(true)}>
              Change the plan
            </Button>
          </div>
        </>
      )}
    </div>
  );
}

/** Under a question the run left for later: it is over, and the answer picks it back up. */
export const PARKED_WORDS =
  "Paused until you answer. Claude's work so far is saved to the branch: answer any time, and a new run picks the session back up from here.";

/** Under the repository check's question: nothing has been changed yet, and the pick decides. */
export const REPO_ASK_WORDS =
  "Autopilot could not tell from the code which repository this ticket is about. Nothing has been changed yet: your pick decides, and the coding run starts there.";

/** A sent answer to a question left for later. */
export const RESUMES_WORDS = "Sent. A new run picks the session back up with your answer.";

/** Under a kept answer whose run has not started. */
export const KEPT_WORDS = "The answer is kept, but the run it starts has not started. Start it now: it goes on with this answer.";

/**
 * An answer kept for a question the run left for later, whose run did not start (Autopilot was
 * paused, or Linear failed): the answer as it was given, and one control that starts the run
 * with it. Nothing to type: the kept answer is what the run is given.
 */
function KeptAnswer({
  ask,
  kept,
  now,
  sending,
  failed,
  onStart,
}: {
  ask: Ask;
  kept: NonNullable<PendingAsk["kept"]>;
  now: number;
  sending: boolean;
  failed: string | null;
  onStart: () => void;
}) {
  const answer = kept.answer;
  const ago = now - Date.parse(kept.at);
  const when = Number.isNaN(ago) ? "" : ago < 60_000 ? " just now" : ` ${spanWords(ago)} ago`;
  const lines = linesOf(ask, answer);
  const verdict = answer.kind === "plan" ? (answer.approved ? "Approved the plan" : "Asked for changes") : null;
  return (
    <div className="ask-form">
      {ask.kind === "plan" && <PlanText plan={ask.plan} />}
      <p className="caption">{`${kept.by} answered${when}${verdict ? `: ${verdict}` : ""}`}</p>
      {ask.kind === "questions" && ask.questions.length === 1 && <p className="run-say__words">{ask.questions[0]?.question}</p>}
      <Lines lines={lines} />
      {failed !== null && (
        <p className="ask-form__problem" role="alert">
          {failed}
        </p>
      )}
      <div className="ask-form__actions">
        <Button variant="primary" size="medium" aria-disabled={sending || undefined} onClick={() => !sending && onStart()}>
          {sending ? "Starting" : "Start the run"}
        </Button>
      </div>
    </div>
  );
}

/**
 * The question or plan the session waits on, with its controls: options to pick, the person's
 * own words, Send answer; or Approve and start coding, and Change the plan. It says how long
 * Claude has waited, and until when the session waits.
 */
export function AskCard({
  pending,
  step,
  onSend,
  now,
}: {
  pending: PendingAsk;
  step: AnswerStep;
  onSend: (askId: string, answer: AskAnswer) => void;
  now: number;
}) {
  const headingId = useId();
  const mine = step.step !== "idle" && step.askId === pending.askId ? step : null;
  const sending = mine?.step === "sending";
  const failed = mine?.step === "failed" ? mine.message : null;
  const asked = askedWords(pending.askedAt, now);
  const send = (answer: AskAnswer) => onSend(pending.askId, answer);
  const kept = pending.kept;
  if (kept !== undefined) {
    return (
      <section className="ask-card" aria-labelledby={headingId} data-kind={pending.kind}>
        <h3 className="ask-card__head" id={headingId}>
          <span className="ask-card__dot" aria-hidden="true" />
          Answered, run not started
        </h3>
        <KeptAnswer ask={pending} kept={kept} now={now} sending={sending} failed={failed} onStart={() => send(kept.answer)} />
        <p className="caption">{KEPT_WORDS}</p>
      </section>
    );
  }
  return (
    <section className="ask-card" aria-labelledby={headingId} data-kind={pending.kind}>
      <h3 className="ask-card__head" id={headingId}>
        <span className="ask-card__dot" aria-hidden="true" />
        {pending.kind === "plan" ? "Plan ready for your OK" : "Claude needs you"}
        {asked !== "" && <span className="ask-card__when">{` · ${asked}`}</span>}
      </h3>
      {pending.kind === "plan" ? (
        <PlanForm key={pending.askId} ask={pending} sending={sending} failed={failed} onSend={send} reads={readsFor(pending)} />
      ) : (
        <QuestionsForm
          key={pending.askId}
          ask={pending}
          sending={sending}
          failed={failed}
          onSend={send}
          parked={pending.parkedAt !== undefined}
          reads={readsFor(pending)}
        />
      )}
      <p className="caption">
        {isRepoAsk(pending) ? REPO_ASK_WORDS : pending.parkedAt !== undefined ? PARKED_WORDS : waitWords(pending.waitUntil, now)}
      </p>
    </section>
  );
}

/**
 * The reply box under the transcript: words for Claude at any time while the session runs,
 * which it reads after its current step. Once the session has ended it takes none.
 */
export function ReplyBox({ open, state, after }: { open: boolean; state: MessagesState; after: number }) {
  const fieldId = useId();
  const hintId = useId();
  const [text, setText] = useState("");
  const [problem, setProblem] = useState<string | null>(null);
  const sending = state.now.step === "sending";
  const failed = state.now.step === "failed" ? state.now.message : null;

  const submit = () => {
    if (!open || sending) return;
    const checked = checkMessage(text);
    if (!checked.ok) {
      setProblem(text.trim() === "" ? null : checked.why);
      return;
    }
    setProblem(null);
    const sent = text;
    void state.send(checked.value, after).then((taken) => {
      // What was written meanwhile stays.
      if (taken) setText((now) => (now === sent ? "" : now));
    });
  };

  return (
    <form
      className="ui-card reply"
      aria-label="Message Claude"
      onSubmit={(event) => {
        event.preventDefault();
        submit();
      }}
      noValidate
    >
      <label className="reply__label" htmlFor={fieldId}>
        Message Claude
      </label>
      <CountedText
        id={fieldId}
        className="reply__text"
        rows={2}
        max={ASK_LIMITS.message}
        files
        placeholder="Add something, or steer it."
        value={text}
        disabled={!open}
        aria-describedby={hintId}
        onText={(words) => {
          setProblem(null);
          setText(words);
        }}
        onKeyDown={(event) => {
          if (event.key === "Enter" && (event.metaKey || event.ctrlKey)) {
            event.preventDefault();
            submit();
          }
        }}
      />
      <div className="reply__foot">
        <p className="caption" id={hintId}>
          {open
            ? "Claude reads it after its current step. Leave whenever you like: anything it asks waits here and on Home."
            : "The session has ended, so Claude reads no more messages."}
        </p>
        {/* Closed for good once the session ends; while there is nothing to send, it stays where the focus can be. */}
        <Button
          type="submit"
          variant="secondary"
          size="medium"
          disabled={!open}
          aria-disabled={sending || text.trim() === "" || undefined}
        >
          {sending ? "Sending" : "Send"}
        </Button>
      </div>
      {(problem ?? failed) !== null && (
        <p className="reply__problem" role="alert">
          {problem ?? `Not sent. ${failed}`}
        </p>
      )}
    </form>
  );
}

/** Settings, Runs' switches, as the frame says them. An older API leaves the third out: off. */
export type RunAutoOn = { approvePlans: boolean; takeRecommended: boolean; autoMerge?: boolean };

/** How a run ends: who merges its pull request, by Settings, Runs' "Merge automatically". */
export function endWords(auto: RunAutoOn | undefined): string {
  return auto?.autoMerge
    ? "Autopilot opens a pull request when the work is done, and merges it once Codex has approved the code and its checks have passed (Settings, Runs). Anything else waits for you."
    : "Autopilot opens a pull request when the work is done. You merge it.";
}

/**
 * How "When it needs you" starts: what Autopilot answers by itself with Settings, Runs' switches
 * on, then that it asks the rest. With both off, the words are as they always were.
 */
export function autoLead(auto: RunAutoOn | undefined): string {
  if (auto?.approvePlans && auto.takeRecommended) {
    return "Autopilot approves a plan once Codex has reviewed it, and takes Claude's recommended answers, without waiting (Settings, Runs). Anything else, it asks";
  }
  if (auto?.approvePlans) return "Autopilot approves a plan once Codex has reviewed it, without waiting (Settings, Runs). Anything else, it asks";
  if (auto?.takeRecommended) return "Autopilot takes Claude's recommended answers without waiting (Settings, Runs). Anything else, it asks";
  return "It asks";
}

/**
 * This session, in the side column: where it runs, the skill it uses, what happens when it
 * needs the person, and how it ends. docs/sessions.md says each of these.
 */
export function ThisSession({ skill, live }: { skill: string | null; live: boolean }) {
  // Settings, Runs' switches, as the frame has them: what Autopilot answers by itself.
  const auto = useShell().data?.runAuto;
  const from =
    skill === null
      ? null
      : skill.startsWith("ap-")
        ? `${skill}, from Autopilot's own skills.`
        : skill.includes(":")
          ? `${skill}.`
          : `${skill}, from the repo's .claude/skills.`;
  return (
    <Card title="This session">
      <dl className="run-session">
        <div>
          <dt>Runs in</dt>
          <dd>{live ? "A worker of its own, live now." : "A worker of its own. The session has ended."}</dd>
        </div>
        <div>
          <dt>Skill</dt>
          <dd>
            {from === null
              ? "None so far. Claude uses the skill Autopilot picked for the run, or one of the repo's when one fits."
              : `${from} The repo's own settings, hooks and MCP servers stay off.`}
          </dd>
        </div>
        <div>
          <dt>When it needs you</dt>
          <dd>
            {autoLead(auto)} here and in Home's Needs you, and waits up to 2 hours in all, which do not count against its
            working time. With no answer by then, Autopilot saves Claude's work to the branch and pauses the run. The question
            stays open here: answer it any time, and a new run picks the session back up.
          </dd>
        </div>
        <div>
          <dt>At the end</dt>
          <dd>{endWords(auto)}</dd>
        </div>
      </dl>
    </Card>
  );
}
