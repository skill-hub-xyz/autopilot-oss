import { useId, useState, type ReactNode } from "react";
import { DRAFT_LIMITS, canStart, doneWhenItems, judgeDraft } from "@autopilot/core/screens";
import { useActions, type Actions } from "../../api/actions";
import { ApiError, SignedOutError } from "../../api/client";
import { useResource, type Resource } from "../../api/resource";
import type {
  CreatedTickets,
  DraftFields,
  DraftState,
  LinearUsage,
  RepoKey,
  ShellData,
  TicketDraft,
} from "../../api/types";
import { CountedText, tooLong } from "../../components/CountedText";
import { Button } from "../../components/Button";
import { Card } from "../../components/Card";
import { DataAge } from "../../components/DataAge";
import { ExternalLink } from "../../components/ExternalLink";
import { Notice } from "../../components/Notice";
import { StatusMark } from "../../components/StatusPill";
import { CheckIcon, SparkIcon } from "../../components/icons";
import { plural } from "../../lib/format";
import { readinessLabel, readinessTone, startNote } from "../../lib/labels";
import { Link, navigate, pathTo } from "../../lib/router";
import { PATHS, isReady } from "../../routes";
import { useShell } from "../../shell/useShell";
import { sentPath } from "../send/SendControl";
import { useRepoName } from "../send/ticket";
import { runStarts } from "../waits";
import { USAGE_ADDRESS, getUsage, saveDraft } from "./api";
import type { DraftProgress } from "./useDraft";

const TITLE = "2 · Check the draft";

/**
 * Step 2: the draft, as its task writes it and then as the person checks it. A ready draft
 * can be changed before it goes to Linear; its readiness is worked out again as it changes,
 * by the backlog's rules. Once saving has begun it can no longer change: the page shows what
 * was saved, and finishes the save with it.
 */
export function DraftPanel({
  draft,
  progress,
  created,
  onSaved,
  onStartOver,
}: {
  draft: Resource<DraftState>;
  /** What the draft task's events say. */
  progress: DraftProgress | null;
  /** What saving made, when it was saved from this page. */
  created: CreatedTickets | null;
  onSaved: (created: CreatedTickets) => void;
  onStartOver: () => void;
}) {
  const data = draft.data;
  const age = <DataAge at={draft.at} failed={draft.error !== null} />;

  if (data === null) {
    return (
      <DraftCard end={age}>
        {draft.error !== null ? (
          <Notice
            action={
              <Button variant="tertiary" size="compact" onClick={draft.reload}>
                Try again
              </Button>
            }
          >
            {draft.error}
          </Notice>
        ) : (
          <Waiting />
        )}
      </DraftCard>
    );
  }

  if (data.state === "drafting") {
    return (
      <DraftCard
        end={
          <>
            <StatusMark tone="primary" label="Drafting" pulse />
            {age}
          </>
        }
      >
        <p className="new-task__drafting">
          <SparkIcon />
          <span>Autopilot is reading the code and drafting the ticket. It takes a few minutes.</span>
        </p>
        <p className="new-task__now" aria-live="polite">
          {progress?.kind === "doing" ? progress.text : progress?.kind === "starting" ? "The draft task is starting." : ""}
        </p>
        <Waiting />
      </DraftCard>
    );
  }

  if (data.state === "failed" || data.draft === null) {
    return (
      <DraftCard
        end={
          <>
            <StatusMark tone="error" label="Failed" />
            {age}
          </>
        }
      >
        <Notice>{data.error ?? "The draft failed."}</Notice>
        {progress?.kind === "unrecorded" && <p className="caption">Its steps are not on record.</p>}
        <p className="caption">Change what you asked for if it helps, then draft the ticket again.</p>
      </DraftCard>
    );
  }

  const saved = created ?? data.created;
  if (saved !== null) {
    const fixing = data.ticket?.key ?? null;
    return (
      <DraftCard end={age}>
        <Saved
          created={saved}
          fixing={fixing}
          // What was saved is sent: the server keeps it.
          onSendRest={() => saveDraft({ draftId: data.draftId, start: true }, fixing)}
          onSaved={onSaved}
          onStartOver={onStartOver}
        />
      </DraftCard>
    );
  }

  return (
    <DraftEditor
      key={data.draftId}
      draftId={data.draftId}
      draft={data.draft}
      savedFields={data.savedFields}
      ticket={data.ticket}
      picked={data.asked.picked}
      age={age}
      onSaved={onSaved}
      onRefresh={draft.reload}
    />
  );
}

function DraftCard({ end, children }: { end?: ReactNode; children: ReactNode }) {
  return (
    <div className="new-task__draft">
      <Card title={TITLE} end={end}>
        {children}
      </Card>
    </div>
  );
}

function Waiting() {
  return (
    <div className="new-task__waiting" aria-hidden="true">
      <span className="skeleton" />
      <span className="skeleton" />
      <span className="skeleton" />
    </div>
  );
}

/** A draft as the person changes it. */
interface Edit {
  title: string;
  description: string;
  /** The repositories the draft named, each kept or left out. */
  repos: { repo: RepoKey; reason: string; on: boolean }[];
  /** One check per line. */
  doneWhen: string;
}

const editOf = (draft: TicketDraft): Edit => ({
  title: draft.title,
  description: draft.description,
  repos: draft.repos.map(({ repo, reason }) => ({ repo, reason, on: true })),
  doneWhen: draft.doneWhen.join("\n"),
});

/** What was saved, shown as the editor shows a draft: the repositories it left out unticked. */
const savedEditOf = (draft: TicketDraft, saved: DraftFields): Edit => ({
  title: saved.title,
  description: saved.description,
  repos: [
    ...saved.repos.map(({ repo, reason }) => ({ repo, reason, on: true })),
    ...draft.repos
      .filter((part) => !saved.repos.some((kept) => kept.repo === part.repo))
      .map(({ repo, reason }) => ({ repo, reason, on: false })),
  ],
  doneWhen: saved.doneWhen.join("\n"),
});

/** What is wrong with the draft as it stands, so that it cannot be saved. Null when nothing is. */
function unsaveable(edit: Edit, doneWhen: readonly string[]): string | null {
  if (edit.title.trim() === "") return "The ticket needs a title.";
  if (tooLong(edit.title.trim(), DRAFT_LIMITS.title)) return `The title has at most ${DRAFT_LIMITS.title} characters.`;
  if (tooLong(edit.description.trim(), DRAFT_LIMITS.description)) {
    return `What the ticket says has at most ${DRAFT_LIMITS.description.toLocaleString("en-US")} characters.`;
  }
  if (doneWhen.length > DRAFT_LIMITS.doneWhen) {
    return `List at most ${DRAFT_LIMITS.doneWhen} checks under Done when.`;
  }
  if (doneWhen.some((item) => item.length > DRAFT_LIMITS.item)) {
    return `Each check under Done when has at most ${DRAFT_LIMITS.item} characters.`;
  }
  return null;
}

/**
 * Why Start cannot be pressed now, in the person's words. Null when it can. A draft that lacks
 * details can: Claude asks for them on the session page. One a session does not take cannot
 * (see canStart).
 */
function startBlocked(
  readiness: { readiness: string; reason: string },
  shell: ShellData | null,
  needed: number,
): string | null {
  if (!canStart(readiness)) {
    return `Autopilot does not start this ticket: ${readiness.reason.toLowerCase()}. Change the draft, or save it to Linear only.`;
  }
  if (shell?.paused === true) return "Autopilot is paused. Resume it to start new work.";
  const slots = shell?.slots ?? null;
  // With no limit set in Settings, there are always free slots.
  if (slots !== null && slots.total !== null && slots.used + needed > slots.total) {
    return `Starting needs ${plural(needed, "free agent slot")}, and ${slots.used} of ${slots.total} are in use.`;
  }
  return null;
}

function DraftEditor({
  draftId,
  draft,
  savedFields,
  ticket,
  picked,
  age,
  onSaved,
  onRefresh,
}: {
  draftId: string;
  draft: TicketDraft;
  /** What saving began with: shown as it is, and finished with. Null before any save. */
  savedFields: DraftFields | null;
  ticket: DraftState["ticket"];
  /** The person picked the repository, rather than Autopilot. */
  picked: boolean;
  age: ReactNode;
  onSaved: (created: CreatedTickets) => void;
  /** Reads the draft again: after a save that failed, saving may have begun. */
  onRefresh: () => void;
}) {
  const titleId = useId();
  const textId = useId();
  const doneId = useId();
  const [changed, setEdit] = useState<Edit>(() => editOf(draft));
  const [saving, setSaving] = useState<"start" | "save" | null>(null);
  const [failed, setFailed] = useState<string | null>(null);
  const shell = useShell();
  const actions = useActions();
  const fixing = ticket?.key ?? null;
  // Changing a ticket makes none, so Linear's count matters only for new tickets.
  const usage = useResource(fixing === null ? USAGE_ADDRESS : null, getUsage);
  const locked = savedFields !== null;
  const edit = savedFields !== null ? savedEditOf(draft, savedFields) : changed;

  const change = (part: Partial<Edit>) => setEdit((now) => ({ ...now, ...part }));
  const doneWhen = doneWhenItems(edit.doneWhen.split("\n"));
  const fields: DraftFields = savedFields ?? {
    title: edit.title.trim(),
    description: edit.description,
    repos: edit.repos.filter((part) => part.on).map(({ repo, reason }) => ({ repo, reason })),
    doneWhen,
    figmaUrl: draft.figmaUrl,
  };
  const judged = judgeDraft(fields, ticket ?? undefined);
  const needed = fixing === null ? Math.max(1, fields.repos.length) : 1;
  const wrong = locked ? null : unsaveable(edit, doneWhen);
  const blocked = wrong ?? startBlocked(judged, shell.data, needed);

  const save = (start: boolean) => {
    setSaving(start ? "start" : "save");
    setFailed(null);
    // Before any ticket goes: see openRun.
    const asked = Date.now();
    // Once saving has begun, the server finishes with what it kept.
    saveDraft(locked ? { draftId, start } : { draftId, draft: fields, start }, fixing).then(
      (created) => {
        setSaving(null);
        onSaved(created);
        if (start) openRun(actions, created, asked);
      },
      (cause: unknown) => {
        if (cause instanceof SignedOutError) return;
        setSaving(null);
        setFailed(cause instanceof ApiError ? cause.message : "The request did not finish.");
        // Part of it may be in Linear now: the draft is read again, and shows what was saved.
        onRefresh();
      },
    );
  };

  return (
    <DraftCard
      end={
        <>
          <StatusMark
            variant="pill"
            tone={readinessTone(judged.readiness)}
            label={`${readinessLabel(judged.readiness)} · ${judged.reason}`}
          />
          {age}
        </>
      }
    >
      {locked && (
        <p className="new-task__locked" role="status">
          Saving has begun, so this draft can no longer change. Finish saving it as it is.
        </p>
      )}
      <div className="new-task__field">
        <label className="new-task__label" htmlFor={titleId}>
          Title
        </label>
        <CountedText
          line
          id={titleId}
          className="new-task__input new-task__title"
          max={DRAFT_LIMITS.title}
          value={edit.title}
          readOnly={locked}
          onText={(title) => change({ title })}
        />
      </div>

      <div className="new-task__field">
        <label className="new-task__label" htmlFor={textId}>
          What the ticket says
        </label>
        <CountedText
          id={textId}
          className="new-task__input"
          rows={6}
          max={DRAFT_LIMITS.description}
          value={edit.description}
          readOnly={locked}
          onText={(description) => change({ description })}
        />
      </div>

      <Repositories
        edit={edit}
        picked={picked}
        fixing={fixing}
        locked={locked}
        onToggle={(repo) =>
          change({ repos: edit.repos.map((part) => (part.repo === repo ? { ...part, on: !part.on } : part)) })
        }
      />

      <div className="new-task__field">
        <label className="new-task__label" htmlFor={doneId}>
          Done when
        </label>
        <textarea
          id={doneId}
          className="new-task__input"
          rows={Math.max(3, doneWhen.length + 1)}
          value={edit.doneWhen}
          readOnly={locked}
          aria-describedby={`${doneId}-hint`}
          onChange={(event) => change({ doneWhen: event.target.value })}
        />
        <span className="new-task__hint" id={`${doneId}-hint`}>
          One check per line. The ticket lists them as a checklist.
        </span>
      </div>

      {fields.figmaUrl !== null && (
        <p className="new-task__figma">
          <span className="new-task__label">Figma</span>
          <ExternalLink href={fields.figmaUrl}>{fields.figmaUrl}</ExternalLink>
        </p>
      )}

      {draft.gaps.length > 0 && (
        <ul className="new-task__gaps" aria-label="What the ticket still lacks">
          {draft.gaps.map((gap) => (
            <li key={gap.text} className="new-task__gap">
              <span className="new-task__gap-dot" aria-hidden="true" />
              <span>
                {gap.text} {gap.fix}
              </span>
            </li>
          ))}
        </ul>
      )}

      {failed !== null && <Notice>{failed}</Notice>}
      <div className="new-task__save">
        <Button
          variant="primary"
          disabled={blocked !== null}
          aria-disabled={saving !== null || undefined}
          onClick={saving === null ? () => save(true) : undefined}
        >
          {saving === "start" ? "Starting" : fixing === null ? "Create and start" : "Update and start"}
        </Button>
        <Button
          variant="tertiary"
          disabled={wrong !== null}
          aria-disabled={saving !== null || undefined}
          onClick={saving === null ? () => save(false) : undefined}
        >
          {saving === "save" ? "Saving" : fixing === null ? "Save to Linear only" : "Update in Linear only"}
        </Button>
      </div>
      {blocked !== null && (
        <p className="new-task__blocked" role="status">
          {blocked}
        </p>
      )}
      {/* What the draft lacks does not hold it back: Claude asks for it once it starts. */}
      {blocked === null && judged.readiness === "needs_input" && <p className="caption">{startNote(judged)}</p>}
      <p className="caption">
        {fixing === null
          ? "Create and start makes the tickets in Linear, then sends each one to Autopilot with the autopilot label. Save to Linear only makes them and sends none."
          : `Update changes ${fixing} in Linear. Update and start then sends it to Autopilot with the autopilot label.`}
      </p>
      {fixing === null && <LinearNote usage={usage} />}
    </DraftCard>
  );
}

function Repositories({
  edit,
  picked,
  fixing,
  locked,
  onToggle,
}: {
  edit: Edit;
  picked: boolean;
  fixing: string | null;
  /** Saving has begun: what is ticked is what was saved. */
  locked: boolean;
  onToggle: (repo: RepoKey) => void;
}) {
  const repoName = useRepoName();
  const kept = edit.repos.filter((part) => part.on);
  const first = kept[0];
  let outcome: string;
  if (kept.length === 0) {
    outcome = "No repository: once the ticket starts, a plan picks the repositories.";
  } else if (fixing !== null) {
    outcome =
      kept.length === 1
        ? `The ticket's title gets the tag that pins it to ${repoName(first?.repo ?? null) ?? "that repository"}.`
        : "The ticket stays one ticket. Its run plans the parts first, one repository at a time.";
  } else {
    outcome =
      kept.length === 1
        ? `One ticket, tagged for ${repoName(first?.repo ?? null) ?? "that repository"}.`
        : "Becomes a feature with one ticket per repository. They run in parallel.";
  }
  return (
    <fieldset className="new-task__picked">
      <legend className="new-task__label">
        {picked ? "The repository you picked" : "Repositories Autopilot picked"}
      </legend>
      {edit.repos.length === 0 ? (
        <p>The draft names no repository.</p>
      ) : (
        <ul className="new-task__picked-list">
          {edit.repos.map((part) => (
            <li key={part.repo}>
              <label className="new-task__picked-repo">
                <input type="checkbox" checked={part.on} disabled={locked} onChange={() => onToggle(part.repo)} />
                <span>
                  <strong>{repoName(part.repo) ?? part.repo}</strong>
                  {" · "}
                  <span className="new-task__reason">{part.reason}</span>
                </span>
              </label>
            </li>
          ))}
        </ul>
      )}
      <p className="caption">{outcome}</p>
    </fieldset>
  );
}

/**
 * Create and start, and Send the rest, then open the live run of the first ticket this send
 * sent, once everything that was to be sent went. When something did not, the page stays, to
 * say what and to send the rest.
 *
 * Every ticket this send sent is waited for (runStarts), so Home and Development say Starting
 * for each until its run shows. The wait is for a run that started after `asked`: when the send
 * was asked for, before any of its tickets went, so not even a run that starts before the
 * answer comes is missed. A ticket an earlier try sent is not this send's (`sentBefore`): its
 * run may be over already, and the page would wait for a run that came and went.
 */
function openRun(
  actions: Actions,
  created: CreatedTickets,
  asked: number,
  sentBefore: ReadonlySet<string> = new Set(),
): void {
  const sent = created.tickets.filter((made) => made.sent && !sentBefore.has(made.key));
  for (const made of sent) actions.wait(runStarts(made.key, { since: asked }));
  if (created.notSent !== null || !isReady(PATHS.run)) return;
  const first = sent[0];
  if (first !== undefined) navigate(sentPath(first.key, asked));
}

/** Linear's count against the Free plan, read live, and whose name the tickets carry. */
function LinearNote({ usage }: { usage: Resource<LinearUsage> }) {
  const data = usage.data;
  let count: string;
  if (data !== null) {
    count = `Linear: ${data.more ? `at least ${data.used}` : data.used} of ${data.limit} tickets used on the Free plan.`;
  } else if (usage.error !== null) {
    count = `Linear's ticket count is not known: ${usage.error}`;
  } else {
    count = "Counting Linear's tickets.";
  }
  const creator =
    data?.creator !== null && data?.creator !== undefined
      ? `Linear records ${data.creator}, the API key's owner, as the creator of each ticket Autopilot makes.`
      : "Linear records the API key's owner as the creator of each ticket Autopilot makes.";
  return (
    <div className="new-task__linear caption">
      <p>
        {count} <DataAge at={usage.at} failed={usage.error !== null} />
      </p>
      <p>{creator}</p>
    </div>
  );
}

/** What saving made or changed, with the way to each ticket, and which went to Autopilot. */
function Saved({
  created,
  fixing,
  onSendRest,
  onSaved,
  onStartOver,
}: {
  created: CreatedTickets;
  fixing: string | null;
  /** Sends the tickets that were not sent. */
  onSendRest: () => Promise<CreatedTickets>;
  onSaved: (created: CreatedTickets) => void;
  onStartOver: () => void;
}) {
  const [sending, setSending] = useState(false);
  const [failed, setFailed] = useState<string | null>(null);
  const actions = useActions();
  const repoName = useRepoName();
  const sent = created.tickets.filter((ticket) => ticket.sent);
  const unsent = created.tickets.filter((ticket) => !ticket.sent);
  const count = (created.parent === null ? 0 : 1) + created.tickets.length;
  const line = fixing !== null ? `Changed ${fixing} in Linear.` : `Created ${plural(count, "ticket")} in Linear.`;
  const live = isReady(PATHS.run);

  const sendRest = () => {
    setSending(true);
    setFailed(null);
    // What went before this try, and when it was asked for: see openRun.
    const before = new Set(sent.map((ticket) => ticket.key));
    const asked = Date.now();
    onSendRest().then(
      (made) => {
        setSending(false);
        onSaved(made);
        openRun(actions, made, asked, before);
      },
      (cause: unknown) => {
        if (cause instanceof SignedOutError) return;
        setSending(false);
        setFailed(cause instanceof ApiError ? cause.message : "The request did not finish.");
      },
    );
  };

  return (
    <div className="new-task__saved" role="status">
      <p className="new-task__saved-line">
        <CheckIcon />
        <span>{line}</span>
      </p>
      <ul className="new-task__made">
        {created.parent !== null && (
          <li>
            <ExternalLink href={created.parent.url}>{created.parent.key}</ExternalLink>
            <span className="new-task__reason">the feature</span>
          </li>
        )}
        {created.tickets.map((made) => (
          <li key={made.key}>
            <ExternalLink href={made.url}>{made.key}</ExternalLink>
            <span className="new-task__reason">{repoName(made.repo) ?? "a plan picks the repositories"}</span>
            {made.sent ? (
              <>
                <StatusMark tone="primary" label="Sent to Autopilot" />
                {live && (
                  <Link className="text-link" href={pathTo(PATHS.run, { ticket: made.key })}>
                    Watch the run
                  </Link>
                )}
              </>
            ) : (
              <StatusMark tone="neutral" label="Not sent" />
            )}
          </li>
        ))}
      </ul>
      {sent.length > 0 && (
        <p className="caption">
          Autopilot starts a run when it takes the ticket up. Until the run shows on its page, nothing is running.
        </p>
      )}
      {unsent.length > 0 && created.notSent !== null && (
        <Notice
          action={
            <Button
              variant="tertiary"
              size="compact"
              aria-disabled={sending || undefined}
              onClick={sending ? undefined : sendRest}
            >
              {sending ? "Sending" : unsent.length === 1 ? "Send it" : "Send the rest"}
            </Button>
          }
        >
          {`Not sent: ${unsent.map((ticket) => ticket.key).join(", ")}. ${created.notSent}`}
        </Notice>
      )}
      {failed !== null && <Notice>{failed}</Notice>}
      {sent.length === 0 && created.notSent === null && (
        <p className="caption">
          {created.tickets.length === 1 ? "It carries" : "They carry"} no autopilot label, so nothing runs. Start{" "}
          {created.tickets.length === 1 ? "it" : "them"} from Home when you are ready.
        </p>
      )}
      <div>
        <Button variant="tertiary" onClick={onStartOver}>
          New task
        </Button>
      </div>
    </div>
  );
}
