import { useId, useState } from "react";
import { canStart, type ClaudeChoice } from "@autopilot/core/screens";
import { ApiError, SignedOutError, sendTicket } from "../../api/client";
import { useResource } from "../../api/resource";
import type { ShellData, TicketView } from "../../api/types";
import { Button, ButtonLink } from "../../components/Button";
import { DataAge } from "../../components/DataAge";
import { ExternalLink } from "../../components/ExternalLink";
import { Notice } from "../../components/Notice";
import { StatusMark } from "../../components/StatusPill";
import { readinessLabel, readinessTone, startNote } from "../../lib/labels";
import { pickIn, useModels } from "../../lib/models";
import { routeTo } from "../../lib/router";
import { PATHS } from "../../routes";
import { useShell } from "../../shell/useShell";
import { NearLimitLine } from "../runners/PlanLimitCard";
import { ClaudePicker, skillAbout } from "./ClaudePicker";
import { StartAfter, startAfterLine } from "../queue/StartAfter";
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
export function stepsFor(repo: string | null, auto?: { approvePlans: boolean; takeRecommended: boolean; autoMerge?: boolean }): string[] {
  // Settings, Runs' switches change what is said of a question, the plan and the merge; with all off, nothing.
  const recommended = auto?.takeRecommended === true;
  const approves = auto?.approvePlans === true;
  const merges = auto?.autoMerge === true;
  if (repo === null) {
    return [
      "A quick check finds which repositories the ticket needs. If it cannot tell, it asks you to pick, in Needs you.",
      recommended
        ? "Each repository then gets a session of its own, in turn: when anything is unclear, Autopilot takes the answer Claude recommends, and asks you here when Claude has none."
        : "Each repository then gets a session of its own, in turn: Claude asks you here when anything is unclear.",
      approves
        ? "Codex reviews each session's plan before any code is written, and the plan is approved once Codex has reviewed it."
        : "Codex reviews each session's plan before any code is written.",
      merges
        ? "Each part opens a pull request, which Codex reviews too. Autopilot merges them once Codex has approved the code and every check has passed; anything else waits for you."
        : "Each part opens a pull request, which Codex reviews too. Nothing merges without you.",
    ];
  }
  return [
    `Claude Code works on the ticket in ${repo}, in a worker of its own, as a session you can follow on this page.`,
    recommended
      ? "If anything is unclear, Claude asks. When it recommends an answer, Autopilot takes it without waiting; any other question waits for you here, and shows in Needs you too."
      : "If anything is unclear, Claude asks you here and waits for your answer. The question shows in Needs you too.",
    approves
      ? "Codex reviews its plan before any code is written, and the plan is approved once Codex has reviewed it. Then it makes the change and runs the repository's checks."
      : "Codex reviews its plan before any code is written. Then it makes the change and runs the repository's checks.",
    merges
      ? "It opens a pull request, which Codex reviews too. Autopilot merges it once Codex has approved the code and every check has passed; anything else waits for you."
      : "It opens a pull request, which Codex reviews too. Nothing merges without you.",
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
 * ticket's number, the model and effort its runs use: Opus 5.6 at max unless picked. It is the top of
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
  // The models offered and the default, as the frame has them (Settings, Models).
  const models = useModels();
  const [claude, setClaude] = useState<ClaudeChoice>(() => ({ ...models.claude.default }));
  // What it starts after: nothing, so it starts now, unless the person ticks tickets.
  const [after, setAfter] = useState<readonly string[]>([]);
  const waitLine = startAfterLine(after);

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
  // Model and Effort are the repository's author binding, or the frame's default, until the
  // person picks their own. A model no longer offered shows, and goes, as the frame says.
  const [ownModel, setOwnModel] = useState(false);
  const startsOn = groups?.author ?? models.claude.default;
  const current: ClaudeChoice = pickIn(models, ownModel ? claude : { ...claude, model: startsOn.model, effort: startsOn.effort });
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
    sendTicket(ticketKey, chosen, after).then(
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
              {[
                ...(waitLine === null ? [] : [`It waits in the Queue until ${after.join(" and ")} ${after.length === 1 ? "has" : "have"} merged, then starts by itself.`]),
                ...stepsFor(view.repo === null ? null : (repo ?? view.repo), shell.data?.runAuto),
              ].map((step) => (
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
                {sending ? "Sending" : after.length > 0 ? "Send to the Queue" : "Start run"}
              </Button>
            )}
            <ButtonLink variant="ghost" {...routeTo(PATHS.home)}>
              Cancel
            </ButtonLink>
            {/* Once the ticket is with Autopilot, its runs keep the pick it was sent with. */}
            {!view.labelled && (
              <ClaudePicker value={chosen} onChange={pick} skills={groups} disabled={sending || settingsWait} />
            )}
            {!view.labelled && <StartAfter forKey={ticketKey} picked={after} onChange={setAfter} disabled={sending} />}
          </div>
          {!view.labelled && waitLine !== null && <p className="start-after-line">{waitLine}</p>}
          {!view.labelled && about !== null && <p className="send-sheet__skill">{about}</p>}
        </>
      )}
    </section>
  );
}
