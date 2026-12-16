import { useId, useState } from "react";
import { DEFAULT_CLAUDE, canStart, type ClaudeChoice } from "@autopilot/core/screens";
import { ApiError, SignedOutError, sendTicket } from "../../api/client";
import { useResource } from "../../api/resource";
import type { ShellData, TicketView } from "../../api/types";
import { Button, ButtonLink } from "../../components/Button";
import { DataAge } from "../../components/DataAge";
import { ExternalLink } from "../../components/ExternalLink";
import { Notice } from "../../components/Notice";
import { StatusMark } from "../../components/StatusPill";
import { readinessLabel, readinessTone, startNote } from "../../lib/labels";
import { routeTo } from "../../lib/router";
import { PATHS } from "../../routes";
import { useShell } from "../../shell/useShell";
import { NearLimitLine } from "../runners/PlanLimitCard";
import { ClaudePicker, skillAbout } from "./ClaudePicker";
import { getSkills, getTicket, skillGroups, skillsAddress, ticketAddress, useRepoName } from "./ticket";
import "./send-sheet.css";
import { isNotYours } from "../mine";

/** How often the sheet reads the ticket again while it is open. */
export const SHEET_REFRESH_MS = 30_000;

/** When Codex gives no review, the run does not wait for one. */
export const NO_REVIEW = "If there is no time for a review, or Codex cannot give one, the run says so and goes on.";

/**
 * What a run does with a ticket. One whose title names its repository is a session on it: Claude
 * asks on its page when it needs the person. One that names none gets a quick repository check
 * first, across the repositories in Settings, and each repository's session then runs in turn.
 */
function stepsFor(repo: string | null): string[] {
  if (repo === null) {
    return [
      "A quick check finds which repositories the ticket needs. If it cannot tell, it asks you to pick, in Needs you.",
      "Each repository then gets a session of its own, in turn: Claude asks you here when anything is unclear.",
      "Codex reviews each session's plan before any code is written.",
      "Each part opens a pull request, which Codex reviews too. Nothing merges without you.",
    ];
  }
  return [
    `Claude Code works on the ticket in ${repo}, in a worker of its own, as a session you can follow on this page.`,
    "If anything is unclear, Claude asks you here and waits for your answer. The question shows in Needs you too.",
    "Codex reviews its plan before any code is written. Then it makes the change and runs the repository's checks.",
    "It opens a pull request, which Codex reviews too. Nothing merges without you.",
  ];
}

/** Why a session does not take a ticket, as a sentence. A reason this app does not know is said as it came. */
function notTaken(ticket: TicketView): string {
  const note = startNote(ticket);
  if (note !== ticket.reason) return note;
  // Only the first letter: a reason may name Figma or Linear.
  return `Autopilot does not start this ticket: ${ticket.reason.charAt(0).toLowerCase()}${ticket.reason.slice(1)}.`;
}

/**
 * Why Start run cannot be pressed now, in the person's words. Null when it can. A ticket that
 * lacks details can: Claude asks for them on the session page. One a session does not take
 * cannot (see canStart).
 */
export function startBlocked(ticket: TicketView, shell: ShellData | null): string | null {
  if (ticket.closed) return "The ticket is closed in Linear.";
  if (ticket.labelled) return "The ticket is with Autopilot already.";
  if (!canStart(ticket)) return notTaken(ticket);
  if (shell?.paused === true) return "Autopilot is paused. Resume it to start new work.";
  const slots = shell?.slots ?? null;
  // With no limit set in Settings, there is always a free slot.
  if (slots !== null && slots.total !== null && slots.used >= slots.total) {
    return `Every agent slot is in use: ${slots.used} of ${slots.total}. Send it when a run ends.`;
  }
  return null;
}

function slotsLine(shell: ShellData | null): string {
  const slots = shell?.slots ?? null;
  if (slots === null) return "Uses 1 agent slot on your Claude subscription. How many are free is not known.";
  if (slots.total === null) {
    return `Uses 1 agent slot on your Claude subscription. ${slots.used} in use now, with no limit on runs at once.`;
  }
  return `Uses 1 of ${slots.total} agent slots on your Claude subscription. ${slots.used} in use now.`;
}

/** A repository's skills change with a merge, not while the sheet is open: read again at most every 10 minutes. */
const SKILLS_REFRESH_MS = 10 * 60_000;

/**
 * The Send sheet: what sending a ticket to Autopilot will do, then Start run. Beside the
 * ticket's number, the model and effort its runs use: Opus 5.5 at max unless picked. It is the top of
 * the live run screen before the run starts, where Start on Home leads. Start run puts the
 * autopilot label on the ticket, and `onStarted` takes the screen on to the run, which shows
 * once Autopilot has started it. A ticket that lacks details starts too: the sheet says what
 * Claude will ask. A refusal is said in the server's words: paused, every agent slot in use,
 * or a ticket a session does not take.
 */
export function SendSheet({
  ticketKey,
  onStarted,
}: {
  ticketKey: string;
  /** `already`: the ticket carried the label before. */
  onStarted: (already: boolean) => void;
}) {
  const headingId = useId();
  const ticket = useResource(ticketAddress(ticketKey), (signal) => getTicket(ticketKey, signal), {
    refreshMs: SHEET_REFRESH_MS,
  });
  const shell = useShell();
  const repoName = useRepoName();
  const [sending, setSending] = useState(false);
  const [failed, setFailed] = useState<string | null>(null);
  const [claude, setClaude] = useState<ClaudeChoice>(DEFAULT_CLAUDE);

  const view = ticket.data;
  const repo = view === null ? null : repoName(view.repo);
  // The repository's skills, for the skill pill: read once, for a ticket with one repository.
  const skillsOf = view !== null && !view.labelled ? view.repo : null;
  const skills = useResource(skillsOf === null ? null : skillsAddress(skillsOf), (signal) => getSkills(skillsOf!, signal), {
    refreshMs: SKILLS_REFRESH_MS,
  });
  const groups = skills.data === null ? null : skillGroups(skills.data);
  // A ticket of one repository starts only once its settings are read: until then Model and
  // Effort would be the product's default, not the author the repository names.
  const settingsWait = skillsOf !== null && skills.data === null;
  // Model and Effort are the repository's author binding, until the person picks their own.
  const [ownModel, setOwnModel] = useState(false);
  const author = groups?.author ?? null;
  const current: ClaudeChoice = !ownModel && author !== null ? { ...claude, model: author.model, effort: author.effort } : claude;
  const pick = (next: ClaudeChoice) => {
    if (next.model !== current.model || next.effort !== current.effort) setOwnModel(true);
    setClaude(next);
  };
  // A skill picked, then switched off in Settings → Skills while the sheet is open, is no longer
  // offered: the run would not use it, so it is not sent, and the pill reads "Autopilot decides".
  const offered = groups === null ? null : [...groups.library, ...groups.imported, ...groups.repo].map((skill) => skill.name);
  const chosen: ClaudeChoice =
    current.skill !== undefined && offered !== null && !offered.includes(current.skill) ? { model: current.model, effort: current.effort } : current;
  const about = groups === null ? null : skillAbout(chosen.skill, groups);
  const blocked = view === null ? null : startBlocked(view, shell.data);

  const start = () => {
    setSending(true);
    setFailed(null);
    sendTicket(ticketKey, chosen).then(
      ({ already }) => {
        setSending(false);
        onStarted(already);
      },
      (cause: unknown) => {
        // The session ended: the sign-in screen is already on its way.
        if (cause instanceof SignedOutError) return;
        setSending(false);
        setFailed(cause instanceof ApiError ? cause.message : "The request did not finish.");
      },
    );
  };

  return (
    <section className="send-sheet" aria-labelledby={headingId} aria-busy={ticket.loading || (settingsWait && skills.error === null)}>
      <div className="send-sheet__head">
        <span className="send-sheet__ticket">
          {view === null ? (
            ticketKey
          ) : (
            <ExternalLink href={view.url}>{`${view.key} in Linear`}</ExternalLink>
          )}
          {view !== null && <span>{repo ?? "A quick check picks the repositories"}</span>}
        </span>
        <h1 className="send-sheet__title" id={headingId}>
          {view === null ? `Send ${ticketKey} to Autopilot` : `Send to Autopilot: ${view.title}`}
        </h1>
        <div className="send-sheet__state">
          {view !== null && (
            <StatusMark
              variant="pill"
              tone={readinessTone(view.readiness)}
              label={`${readinessLabel(view.readiness)} · ${view.reason}`}
            />
          )}
          <DataAge at={ticket.at} failed={ticket.error !== null} />
        </div>
      </div>

      {view === null && ticket.error !== null && (
        <Notice
          action={
            // Another person's ticket stays theirs: trying again changes nothing.
            isNotYours(ticket.error) ? undefined : (
              <Button variant="tertiary" size="compact" onClick={ticket.reload}>
                Try again
              </Button>
            )
          }
        >
          {ticket.error}
        </Notice>
      )}
      {view === null && ticket.error === null && (
        <div className="send-sheet__waiting" aria-hidden="true">
          <span className="skeleton" />
          <span className="skeleton" />
        </div>
      )}

      {view !== null && (
        <>
          <div className="send-sheet__next">
            <h2 className="send-sheet__subtitle">What happens next</h2>
            <ol className="send-sheet__steps">
              {stepsFor(view.repo === null ? null : (repo ?? view.repo)).map((step) => (
                <li key={step}>{step}</li>
              ))}
            </ol>
            {/* The reviews inform the run and do not hold it: see steps/plan-review.ts. */}
            <p className="send-sheet__aside">{NO_REVIEW}</p>
          </div>
          {/* What the ticket lacks does not hold it back: Claude asks for it. */}
          {view.readiness === "needs_input" && !view.closed && !view.labelled && (
            <p className="send-sheet__lacks">{startNote(view)}</p>
          )}
          {/* Taking an unassigned ticket makes it the person's (Team, step 2): said before they start. */}
          {view.assignsYou === true && !view.labelled && !view.closed && (
            <p className="send-sheet__assign">Nobody has this ticket yet: it will be assigned to you in Linear.</p>
          )}
          <p className="send-sheet__slots">{slotsLine(shell.data)}</p>
          {/* One calm line, only when a window of the plan is at least 90% used: it blocks nothing. */}
          {!view.labelled && <NearLimitLine />}
          {blocked !== null && (
            <p className="send-sheet__blocked" role="status">
              {blocked}
            </p>
          )}
          {failed !== null && <Notice>{`${ticketKey} was not sent. ${failed}`}</Notice>}
          {settingsWait && skills.error !== null && (
            <Notice
              action={
                <Button variant="tertiary" size="compact" onClick={skills.reload}>
                  Retry
                </Button>
              }
            >
              {`The repository's settings could not be read, so the run cannot start yet. ${skills.error}`}
            </Notice>
          )}
          <div className="send-sheet__actions">
            {view.labelled ? (
              <Button variant="primary" onClick={() => onStarted(true)}>
                Watch the run
              </Button>
            ) : (
              // While it starts, the button keeps the focus: it waits, and says so.
              <Button
                variant="primary"
                disabled={blocked !== null || settingsWait}
                aria-disabled={sending || undefined}
                onClick={sending ? undefined : start}
              >
                {sending ? "Sending" : "Start run"}
              </Button>
            )}
            <ButtonLink variant="ghost" {...routeTo(PATHS.home)}>
              Cancel
            </ButtonLink>
            {/* Once the ticket is with Autopilot, its runs keep the pick it was sent with. */}
            {!view.labelled && (
              <ClaudePicker value={chosen} onChange={pick} skills={groups} disabled={sending || settingsWait} />
            )}
          </div>
          {!view.labelled && about !== null && <p className="send-sheet__skill">{about}</p>}
        </>
      )}
    </section>
  );
}
