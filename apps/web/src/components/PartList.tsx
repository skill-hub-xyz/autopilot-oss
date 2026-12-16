import type { PullRef, RepoKey, TicketPart } from "../api/types";
import { pullStateLabel } from "../lib/labels";
import { RepoChip } from "./Chip";
import { ExternalLink } from "./ExternalLink";
import { CheckIcon, CrossIcon } from "./icons";
import "./part-list.css";

/** A pull request by its number. A screen reader is told what the number is. */
function PullLink({ pull }: { pull: PullRef }) {
  return (
    <ExternalLink href={pull.url}>
      <span className="visually-hidden">Pull request </span>#{pull.number}
    </ExternalLink>
  );
}

/**
 * A part's place in the order. Once its pull request is merged the place shows a tick, and
 * a cross when it was closed without merging: the mark says it where there is no room for
 * the word.
 */
function Step({ order, pull }: { order: number; pull: PullRef | null }) {
  const ended = pull?.state === "merged" || pull?.state === "closed" ? pull.state : undefined;
  return (
    <span
      className="part__step"
      data-state={ended}
      title={pull ? pullStateLabel(pull.state) : undefined}
      aria-hidden="true"
    >
      {ended === "merged" ? <CheckIcon /> : ended === "closed" ? <CrossIcon /> : order}
    </span>
  );
}

/** A pull request as the server sent it, or null when it cannot be drawn. */
function usablePull(pull: unknown): PullRef | null {
  if (typeof pull !== "object" || pull === null) return null;
  const { number, url, state } = pull as Partial<PullRef>;
  if (typeof number !== "number" || !Number.isFinite(number)) return null;
  if (typeof url !== "string" || typeof state !== "string") return null;
  return pull as PullRef;
}

/**
 * What the server sent as a ticket's parts, as far as it can be drawn. A server from before
 * plans sends none, and a newer one may send what this page does not know.
 */
export function usableParts(parts: unknown): TicketPart[] {
  if (!Array.isArray(parts)) return [];
  return parts.flatMap((part: unknown) => {
    if (typeof part !== "object" || part === null) return [];
    const { repo, pull } = part as Partial<TicketPart>;
    return typeof repo === "string" ? [{ repo, pull: usablePull(pull) }] : [];
  });
}

/**
 * The repositories a ticket is done in, each with its pull request.
 *
 * One repository is a chip, with the pull request's number beside it once there is one.
 * Several are the parts of a plan: one to a line, in the order their pull requests are to
 * be merged. Each line says where its pull request stands: by its mark, to a screen reader
 * in words, and with `showState` in words for everybody.
 *
 * `repo` is drawn when there are no parts: the ticket is not planned yet, or the server is
 * one from before plans.
 */
export function PartList({
  parts,
  repo,
  showState = false,
}: {
  parts: readonly TicketPart[] | undefined;
  repo: RepoKey | null;
  /** Write each pull request's state out. Leave it off where a line has to stay short. */
  showState?: boolean;
}) {
  const list = usableParts(parts);
  const [only] = list;
  if (only === undefined) return <RepoChip repo={repo} />;
  if (list.length === 1) {
    return (
      <span className="part">
        <RepoChip repo={only.repo} />
        {only.pull && <PullLink pull={only.pull} />}
      </span>
    );
  }
  return (
    <ol className="part-list">
      {list.map((part, index) => (
        <li key={index} className="part">
          <Step order={index + 1} pull={part.pull} />
          <RepoChip repo={part.repo} />
          {part.pull ? (
            <>
              <PullLink pull={part.pull} />
              <span className={showState ? "part__state" : "visually-hidden"}>
                {pullStateLabel(part.pull.state)}
              </span>
            </>
          ) : (
            <span className="chip-none">
              <span aria-hidden="true">–</span>
              <span className="visually-hidden">No pull request yet</span>
            </span>
          )}
        </li>
      ))}
    </ol>
  );
}
