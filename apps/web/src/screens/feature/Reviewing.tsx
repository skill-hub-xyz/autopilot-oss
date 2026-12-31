import { useId, useMemo, useState } from "react";
import { ACT_AS_WORDS, REVIEW_WORDS, reviewSentence } from "@autopilot/core/screens";
import { SignedOutError, beginSignIn } from "../../api/client";
import { failureWords, useResource } from "../../api/resource";
import type { ActAsWhy, Askable, FeatureDetail, FeatureReviewing, PullReviewing, ReviewEvent, ReviewLine } from "../../api/types";
import { Avatar } from "../../components/Avatar";
import { Button } from "../../components/Button";
import { Card } from "../../components/Card";
import { DataAge } from "../../components/DataAge";
import { ExternalLink } from "../../components/ExternalLink";
import { StatusMark } from "../../components/StatusPill";
import { formatAgo, plural } from "../../lib/format";
import { useNow } from "../../lib/hooks";
import type { Tone } from "../../lib/labels";
import { shortName } from "../development/labels";
import { PostForm } from "./parts";
import { askForReview, getReviewing, reviewingKey, sendReview } from "./reviewing-api";
import "./reviewing.css";

/**
 * The ticket page's Reviews card (docs/how-it-works.md, "Reviewers"). Each open pull request of
 * the ticket: who is asked to review it, and each person's newest review, made here or on GitHub
 * alike. Anyone who may see the ticket and is neither its person nor whoever opened the pull
 * request reviews it here: Approve, Request changes, Comment, each a review on GitHub in their
 * own name, on the commit the page shows. A reviewer's Request changes also starts the agent
 * on the ticket with their words, when GitHub lets them write to the repository; the form says
 * which before the press. The ticket's person, and an admin, ask people to review it.
 * Autopilot acts as the person on GitHub, never as itself: where it cannot, the card says why
 * and offers Sign in again.
 */

/** As often as the page itself is read again. */
const REFRESH_MS = 60_000;

const TONE: Record<ReviewLine["state"], Tone> = { approved: "success", changes: "attention", commented: "neutral", dismissed: "archived" };

const pullName = (pull: Pick<PullReviewing, "repo" | "number">) => `${shortName(pull.repo)} #${pull.number}`;

/** Where Autopilot cannot act as the person: the one line, and Sign in again where that mends it. */
function ActAsLine({ why, doing }: { why: ActAsWhy; doing: string }) {
  const [leaving, setLeaving] = useState(false);
  const [failed, setFailed] = useState<string | null>(null);
  const signIn = () => {
    setLeaving(true);
    setFailed(null);
    beginSignIn().catch((cause: unknown) => {
      setLeaving(false);
      if (!(cause instanceof SignedOutError)) setFailed(failureWords(cause));
    });
  };
  return (
    <div className="reviewing__act-as">
      <p className="caption">{ACT_AS_WORDS[why]}</p>
      {why !== "no_access" && (
        <div className="feature-confirm__actions">
          <Button variant="secondary" size="compact" disabled={leaving} onClick={signIn}>
            {leaving ? "Opening sign-in" : `Sign in again to ${doing}`}
          </Button>
        </div>
      )}
      {failed !== null && (
        <p className="caption" role="alert">
          {failed}
        </p>
      )}
    </div>
  );
}

/** One person's newest review. */
function Line({ line, now }: { line: ReviewLine; now: number }) {
  const ago = line.at === null ? "" : formatAgo(line.at, now);
  return (
    <li className="reviewing__line">
      <Avatar name={line.login} size="small" />
      <span className="reviewing__said">
        <StatusMark tone={TONE[line.state]} label={reviewSentence(line.login, line.state)} />
        <span className="caption">
          {line.commit !== null && <> at {line.commit.slice(0, 7)}</>}
          {!line.current && line.commit !== null && " · an earlier commit"}
          {ago !== "" && (
            <>
              {" · "}
              <time dateTime={line.at ?? undefined}>{ago}</time>
            </>
          )}
        </span>
      </span>
    </li>
  );
}

/** Approve, Request changes and Comment, for one pull request. */
function ReviewControls({
  ticketKey,
  pull,
  owner,
  onSaid,
}: {
  ticketKey: string;
  pull: PullReviewing;
  owner: string | null;
  onSaid: (said: { text: string; bad: boolean }) => void;
}) {
  const [open, setOpen] = useState<"changes" | "comment" | null>(null);
  const [approving, setApproving] = useState(false);
  const name = pullName(pull);
  const send = async (event: ReviewEvent, text: string, key?: string) => {
    const result = await sendReview(ticketKey, { repo: pull.repo, number: pull.number, sha: pull.headSha, event, text, ...(key ? { key } : {}) });
    setOpen(null);
    if (event === "approve") onSaid({ text: `You approved ${name}.`, bad: false });
    else if (event === "comment") onSaid({ text: `Your comment is on ${name} on GitHub.`, bad: false });
    else if (result.started) onSaid({ text: `Your review is on GitHub, and the agent is making the changes with your words. ${owner ?? "The ticket's person"} is told.`, bad: false });
    else onSaid({ text: `Your review is on GitHub. ${result.agent ?? ""}`.trim(), bad: false });
  };
  const approve = () => {
    setApproving(true);
    send("approve", "").then(
      () => setApproving(false),
      (cause: unknown) => {
        setApproving(false);
        onSaid({ text: `Not approved. ${failureWords(cause)}`, bad: true });
      },
    );
  };
  const approved = pull.yours?.state === "approved" && pull.yours.current;
  return (
    <div className="reviewing__controls">
      {open === null && (
        <div className="feature-confirm__actions">
          {!approved && (
            <Button variant="primary" size="compact" disabled={approving} onClick={approve} aria-label={`Approve ${name}`}>
              {approving ? "Approving" : "Approve"}
            </Button>
          )}
          <Button variant="secondary" size="compact" disabled={approving} onClick={() => setOpen("changes")} aria-label={`Request changes on ${name}`}>
            Request changes
          </Button>
          <Button variant="tertiary" size="compact" disabled={approving} onClick={() => setOpen("comment")} aria-label={`Comment on ${name}`}>
            Comment
          </Button>
        </div>
      )}
      {open === "changes" && (
        <PostForm
          label="What should change?"
          button="Request changes"
          hint={
            // What will happen, before the press: the agent starts only for someone GitHub lets write to the repository.
            pull.changesStart
              ? "It goes to GitHub as your review, in your name. The agent starts on it with your words, and the ticket's person is told."
              : `It goes to GitHub as your review, in your name. ${REVIEW_WORDS.writersOnly}`
          }
          subject={`${pull.repo}#${pull.number}@${pull.headSha}`}
          onPost={(text, key) => send("changes", text, key)}
          onCancel={() => setOpen(null)}
        />
      )}
      {open === "comment" && (
        <PostForm
          label="Your comment"
          button="Comment"
          hint="It goes to GitHub as your review comment, in your name. Nothing starts."
          subject={`${pull.repo}#${pull.number}@${pull.headSha}`}
          onPost={(text) => send("comment", text)}
          onCancel={() => setOpen(null)}
        />
      )}
    </div>
  );
}

/** Ask for review: pick members of the organization, asked on GitHub in the asker's name. */
function AskReview({
  ticketKey,
  pull,
  askable,
  onSaid,
}: {
  ticketKey: string;
  pull: PullReviewing;
  askable: readonly Askable[];
  onSaid: (said: { text: string; bad: boolean }) => void;
}) {
  const ids = useId();
  const [open, setOpen] = useState(false);
  const [find, setFind] = useState("");
  const [picked, setPicked] = useState<ReadonlySet<string>>(new Set());
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState<string | null>(null);
  const asked = useMemo(() => new Set(pull.asked.map((one) => one.toLowerCase())), [pull.asked]);
  // Not whoever opened it, and not those asked already.
  const people = askable.filter(
    (one) => one.login.toLowerCase() !== pull.author?.toLowerCase() && !asked.has(one.login.toLowerCase()),
  );
  const shown = people.filter((one) => one.login.toLowerCase().includes(find.trim().toLowerCase()));
  const name = pullName(pull);
  if (!open) {
    return (
      <div className="feature-confirm__actions">
        <Button variant="secondary" size="compact" onClick={() => setOpen(true)} aria-label={`Ask for review of ${name}`}>
          Ask for review
        </Button>
      </div>
    );
  }
  const toggle = (login: string) =>
    setPicked((was) => {
      const next = new Set(was);
      if (next.has(login)) next.delete(login);
      else next.add(login);
      return next;
    });
  const ask = () => {
    const logins = [...picked];
    setBusy(true);
    setFailed(null);
    askForReview(ticketKey, { repo: pull.repo, number: pull.number, people: logins }).then(
      (answer) => {
        setBusy(false);
        setOpen(false);
        setPicked(new Set());
        onSaid({ text: `Asked ${answer.asked.join(", ")} to review ${name}.`, bad: false });
      },
      (cause: unknown) => {
        setBusy(false);
        setFailed(failureWords(cause));
      },
    );
  };
  return (
    <div className="reviewing__ask" role="group" aria-labelledby={`${ids}-title`}>
      <p className="reviewing__ask-title" id={`${ids}-title`}>
        Ask for review of {name}
      </p>
      {people.length === 0 ? (
        <p className="caption">Everyone in the organization who could review it is asked already.</p>
      ) : (
        <>
          <label className="visually-hidden" htmlFor={`${ids}-find`}>
            Find a person
          </label>
          <input
            id={`${ids}-find`}
            className="reviewing__find"
            type="search"
            placeholder="Find a person"
            value={find}
            onChange={(event) => setFind(event.target.value)}
          />
          <ul className="reviewing__people" role="list">
            {shown.map((one) => (
              <li key={one.login}>
                <label className="reviewing__person">
                  <input type="checkbox" aria-label={one.login} checked={picked.has(one.login)} disabled={busy} onChange={() => toggle(one.login)} />
                  <Avatar name={one.login} src={one.avatarUrl} size="small" />
                  <span>{one.login}</span>
                </label>
              </li>
            ))}
            {shown.length === 0 && <li className="caption">Nobody by that name.</li>}
          </ul>
        </>
      )}
      <p className="caption">GitHub asks them in your name.</p>
      {failed !== null && (
        <p className="caption reviewing__failed" role="alert">
          {failed}
        </p>
      )}
      <div className="feature-confirm__actions">
        <Button variant="primary" size="compact" disabled={busy || picked.size === 0} onClick={ask}>
          {busy ? "Asking" : picked.size === 0 ? "Ask" : `Ask ${plural(picked.size, "person", "people")}`}
        </Button>
        <Button variant="ghost" size="compact" disabled={busy} onClick={() => setOpen(false)}>
          Cancel
        </Button>
      </div>
    </div>
  );
}

/** One open pull request's part of the card. */
function PullPart({ data, pull, now }: { data: FeatureReviewing; pull: PullReviewing; now: number }) {
  const [said, setSaid] = useState<{ text: string; bad: boolean } | null>(null);
  const name = pullName(pull);
  const approved = pull.yours?.state === "approved" && pull.yours.current;
  return (
    <section className="reviewing__pull" aria-label={name}>
      <p className="reviewing__head">
        <span className="reviewing__name">{name}</span>
        <ExternalLink href={pull.url}>On GitHub</ExternalLink>
      </p>
      <p className="caption">
        {pull.asked.length === 0 ? "Nobody is asked to review it." : `Asked to review: ${pull.asked.join(", ")}`}
      </p>
      {pull.reviews.length === 0 ? (
        <p className="caption">No reviews yet.</p>
      ) : (
        <ul className="reviewing__lines" role="list">
          {pull.reviews.map((line) => (
            <Line key={line.login} line={line} now={now} />
          ))}
        </ul>
      )}
      {approved && (
        <p className="reviewing__yours">
          <StatusMark tone="success" label="You approved this commit." />
        </p>
      )}
      {pull.yours?.state === "approved" && !pull.yours.current && (
        <p className="caption">You approved an earlier commit. A new one came since: approve again if it still holds.</p>
      )}
      {pull.canReview &&
        (data.actAs === "ok" ? (
          <ReviewControls ticketKey={data.key} pull={pull} owner={data.owner} onSaid={setSaid} />
        ) : (
          <ActAsLine why={data.actAs} doing="review" />
        ))}
      {!pull.canReview && pull.cannot !== null && <p className="caption">{pull.cannot}</p>}
      {pull.canAsk &&
        (data.actAs === "ok" ? (
          <AskReview ticketKey={data.key} pull={pull} askable={data.askable} onSaid={setSaid} />
        ) : (
          !pull.canReview && <ActAsLine why={data.actAs} doing="ask" />
        ))}
      {said !== null && (
        <p className={said.bad ? "caption reviewing__failed" : "caption"} role={said.bad ? "alert" : "status"}>
          {said.text}
        </p>
      )}
    </section>
  );
}

/**
 * The card, under the page's own controls. Nothing while the ticket has no open pull request,
 * or the read has not come.
 */
export function ReviewingCard({ detail }: { detail: FeatureDetail }) {
  const now = useNow();
  const open = detail.repos.some((row) => row.pull?.state === "open");
  const reviewing = useResource(open ? reviewingKey(detail.key) : null, (signal) => getReviewing(detail.key, signal), { refreshMs: REFRESH_MS });
  const { data, error } = reviewing;
  if (!open || data === null || data.pulls.length === 0) return null;
  return (
    <Card
      title="Reviews"
      end={
        <p className="caption">
          From GitHub · <DataAge at={data.generatedAt} failed={error !== null} />
        </p>
      }
    >
      {data.viewer === "reviewer" && (
        <p className="caption">
          You review this ticket: you read what {data.owner ?? "its person"} reads, and your review goes to GitHub in your name.
        </p>
      )}
      <div className="reviewing">
        {data.pulls.map((pull) => (
          <PullPart key={`${pull.repo}#${pull.number}`} data={data} pull={pull} now={now} />
        ))}
      </div>
    </Card>
  );
}
