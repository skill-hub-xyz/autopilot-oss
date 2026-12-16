import { SECURITY_LIMITS, SEND_SAID } from "@autopilot/core/screens";
import { useEffect, useRef, type ReactNode } from "react";
import type { FindingRow, SendFindingsResult, SentRepo } from "../../api/types";
import { Button } from "../../components/Button";
import { SparkIcon } from "../../components/icons";
import { Notice } from "../../components/Notice";
import { plural } from "../../lib/format";
import { Link, pathTo } from "../../lib/router";
import { PATHS, isReady } from "../../routes";
import { News } from "../home/News";
import { SendLink } from "../send/SendControl";

/**
 * Send to Autopilot, from Security's list: the bar that appears once a finding is ticked, the
 * one ask before anything is sent, and what came of it. Each repository gets one ticket that
 * carries everything ticked in it, and every other open finding the same changes fix.
 */

/**
 * One repository's part of a send: the findings ticked in it. What its ticket carried (those
 * the same changes fix go along) is the server's to say, in its answer.
 */
export interface SendPart {
  repo: string;
  ticked: number;
}

/** What a Send to Autopilot asks for, repository by repository, in the list's order. */
export function sendPlan(rows: readonly FindingRow[], picked: ReadonlySet<string>): SendPart[] {
  const parts = new Map<string, SendPart>();
  for (const row of rows) {
    if (!picked.has(row.id) || row.send === undefined) continue;
    const part = parts.get(row.repo) ?? { repo: row.repo, ticked: 0 };
    part.ticked += 1;
    parts.set(row.repo, part);
  }
  return [...parts.values()];
}

/**
 * One line of the ask: "example-org/backend: 3 findings ticked". How many the ticket carries is
 * the server's to say, in its answer: it adds findings the same changes fix that the list may not
 * hold, and leaves out fixes that do not fit one ticket.
 */
export function planLine(part: SendPart): string {
  return `${part.repo}: ${plural(part.ticked, "finding")} ticked`;
}

/** Said under the ask's lines: what goes along, and what may wait for the next send. */
export const SEND_ASK_NOTE = "Findings fixed by the same changes go along. What does not fit in one ticket stays in the list, to send next.";

/** Why the ticked findings cannot be sent in one go, in the server's own words. Null: they can. */
export function overLimit(picked: number, parts: readonly SendPart[]): string | null {
  if (picked > SECURITY_LIMITS.sendIds) return SEND_SAID.tooMany;
  if (parts.length > SECURITY_LIMITS.sendRepos) return SEND_SAID.tooManyRepos;
  return null;
}

export type SendStep = "ticked" | "asking" | "sending";

/**
 * The bar under the list while findings are ticked: their count, Send to Autopilot and Clear.
 * Send to Autopilot asks once, in the bar itself: what each repository's ticket will carry, with
 * Send and Cancel. While it is sent, the bar says so. On a phone it stays at the bottom of the
 * screen.
 */
export function SendBar({
  picked,
  parts,
  step,
  onAsk,
  onSend,
  onCancel,
  onClear,
}: {
  picked: number;
  parts: readonly SendPart[];
  step: SendStep;
  onAsk(): void;
  onSend(): void;
  onCancel(): void;
  onClear(): void;
}) {
  const over = overLimit(picked, parts);
  // The ask takes the focus, so it is read out; Cancel gives it back to Send to Autopilot.
  const box = useRef<HTMLDivElement>(null);
  const before = useRef(step);
  useEffect(() => {
    if (step === "asking" || (before.current === "asking" && step === "ticked")) {
      box.current?.querySelector<HTMLButtonElement>("button:not(:disabled)")?.focus();
    }
    before.current = step;
  }, [step]);

  const count = plural(picked, "finding");
  if (step === "ticked") {
    return (
      <div className="sec-send" ref={box} role="group" aria-label="Ticked findings">
        <p className="sec-send__count">
          <span className="sec-strong">{count} ticked</span>
          {over !== null && <span className="caption sec-send__over">{over}</span>}
        </p>
        <div className="sec-send__actions">
          <Button variant="primary" icon={<SparkIcon />} disabled={over !== null} onClick={onAsk}>
            Send to Autopilot
          </Button>
          <Button variant="ghost" onClick={onClear}>
            Clear
          </Button>
        </div>
      </div>
    );
  }
  const sending = step === "sending";
  return (
    <div className="sec-send sec-send--asking" ref={box} role="group" aria-label="Send to Autopilot" aria-busy={sending || undefined}>
      <div className="sec-send__plan">
        <p className="sec-strong">
          {sending
            ? `Sending ${count} to Autopilot`
            : parts.length === 1
              ? `Send ${count} to Autopilot? Autopilot makes one ticket and starts on it.`
              : `Send ${count} to Autopilot? Autopilot makes one ticket for each repository and starts on each.`}
        </p>
        <ul className="sec-send__lines">
          {parts.map((part) => (
            <li key={part.repo}>{planLine(part)}</li>
          ))}
        </ul>
        <p className="caption">{SEND_ASK_NOTE}</p>
      </div>
      <div className="sec-send__actions">
        <Button variant="primary" icon={<SparkIcon />} disabled={sending} onClick={onSend}>
          {sending ? "Sending" : "Send"}
        </Button>
        <Button variant="ghost" disabled={sending} onClick={onCancel}>
          Cancel
        </Button>
      </div>
    </div>
  );
}

/** A ticket named in a line: its page in Autopilot when there is one, its key alone otherwise. */
function TicketName({ ticket }: { ticket: { key: string } }) {
  if (!isReady(PATHS.feature)) return <span className="sec-strong">{ticket.key}</span>;
  return (
    <Link className="text-link sec-strong" href={pathTo(PATHS.feature, { key: ticket.key })}>
      {ticket.key}
    </Link>
  );
}

/** What came of one repository, in a line. Null: nothing to say of it but what the left-out line says. */
function repoLine(part: SentRepo): ReactNode {
  const carried = plural(part.findings, "finding");
  if (part.outcome === "sent" && part.ticket) {
    return (
      <>
        <TicketName ticket={part.ticket} /> was made for {carried} in {part.repo} and sent to Autopilot.
      </>
    );
  }
  if (part.outcome === "notStarted" && part.ticket) {
    return (
      <>
        <TicketName ticket={part.ticket} /> was made for {carried} in {part.repo}, but it was not started. {part.why ?? ""}
        <span className="sec-send__start">
          <SendLink ticketKey={part.ticket.key} size="compact" />
        </span>
      </>
    );
  }
  if (part.outcome === "notMade") {
    return `No ticket was made for ${part.repo}. ${part.why ?? "Linear could not make it. Send again in a moment."}`;
  }
  if (part.why !== null) return `Nothing was sent for ${part.repo}. ${part.why}`;
  return null;
}

/** The ticked findings that did not fit in a repository's ticket, in a line. Null: none. */
function notFitLine(part: SentRepo): string | null {
  if (part.notFit === 0) return null;
  const into = part.ticket ? part.ticket.key : "one ticket";
  return part.notFit === 1
    ? `1 finding in ${part.repo} did not fit in ${into} and is still in the list. Send it next.`
    : `${part.notFit} findings in ${part.repo} did not fit in ${into} and are still in the list. Send them next.`;
}

/** The ticked findings left out, in a line: "2 were left out: they already have a ticket". Null: none. */
export function leftOutLine(result: SendFindingsResult): string | null {
  const ticketed = result.repos.reduce((sum, part) => sum + part.hasTicket, 0);
  const closed = result.repos.reduce((sum, part) => sum + part.notOpen, 0);
  const all = ticketed + closed;
  if (all === 0) return null;
  const were = all === 1 ? "1 was left out" : `${all} were left out`;
  if (closed === 0) return `${were}: ${all === 1 ? "it already has a ticket" : "they already have a ticket"}.`;
  if (ticketed === 0) return `${were}: ${all === 1 ? "it is no longer open" : "they are no longer open"}.`;
  return `${were}: ${ticketed} already ${ticketed === 1 ? "has" : "have"} a ticket and ${closed} ${closed === 1 ? "is" : "are"} no longer open.`;
}

/** What a Send to Autopilot came to: a line for each repository, and one for what was left out. */
export function SentNotice({ result, onDismiss }: { result: SendFindingsResult; onDismiss(): void }) {
  const lines = result.repos
    .flatMap((part) => [
      { key: part.repo, line: repoLine(part) },
      { key: `${part.repo} not fit`, line: notFitLine(part) },
    ])
    .filter((one) => one.line !== null);
  const left = leftOutLine(result);
  const body = (
    <>
      {lines.map((one) => (
        <span key={one.key} className="sec-send__result">
          {one.line}
        </span>
      ))}
      {left !== null && <span className="sec-send__result">{left}</span>}
    </>
  );
  // Everything that was to be sent was: a line that says it worked. Otherwise, what went wrong is said as such.
  // Fixes that did not fit went wrong nowhere: they wait in the list, and the calm line says so.
  const allSent = result.repos.every((part) => part.outcome === "sent" || (part.outcome === "none" && part.why === null));
  if (allSent) return <News onDismiss={onDismiss}>{body}</News>;
  return (
    <Notice
      action={
        <Button variant="ghost" size="compact" onClick={onDismiss}>
          Dismiss
        </Button>
      }
    >
      {body}
    </Notice>
  );
}
