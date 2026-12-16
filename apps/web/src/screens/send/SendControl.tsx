import { useWait } from "../../api/actions";
import { ButtonLink } from "../../components/Button";
import { SparkIcon } from "../../components/icons";
import { pathTo, routeTo } from "../../lib/router";
import { PATHS } from "../../routes";

/**
 * Where a ticket's Start goes: its live run screen, asked to show the Send sheet. The sheet
 * says what a run will do and starts it, and the screen then follows the run. The ask matters
 * only for a ticket that has had runs before: one that has had none shows the sheet anyway.
 */
export const sendPath = (key: string) => `${pathTo(PATHS.run, { ticket: key })}?send=1`;

/**
 * Where Create and start goes once its ticket is sent: the run screen, waiting for the run.
 * It carries when the ticket was sent, so the screen knows the new run from any before it.
 */
export const sentPath = (key: string, at: number) => `${pathTo(PATHS.run, { ticket: key })}?sent=${Math.floor(at)}`;

/**
 * What the run screen's address asks for: the Send sheet, or to wait for a run sent at a
 * time (epoch milliseconds). Null when it does not ask.
 */
export function sendAsk(search: string): { send: boolean; sentAt: number | null } {
  const query = new URLSearchParams(search);
  const sent = query.get("sent") ?? "";
  const at = /^[1-9][0-9]{0,15}$/.test(sent) ? Number(sent) : null;
  return { send: query.get("send") === "1", sentAt: at };
}

/**
 * The Start button of one ticket. It opens the ticket's session page, where the Send sheet
 * asks before anything starts: a session changes the code and opens a pull request, so one
 * press never starts one. It carries the agent's spark: what it starts is Claude's work.
 * Once the ticket is sent, until its run shows, the button reads Starting and leads to the
 * page that waits for the run.
 */
export function SendLink({
  ticketKey,
  size = "default",
  primary = false,
}: {
  ticketKey: string;
  size?: "default" | "compact";
  /** The one action Home asks for, when nothing else waits. */
  primary?: boolean;
}) {
  const wait = useWait(ticketKey, "run");
  if (wait !== null && !wait.late) {
    return (
      <ButtonLink
        variant="secondary"
        size={size}
        icon={<SparkIcon />}
        aria-label={`${ticketKey} is starting: watch the run`}
        {...routeTo(sentPath(ticketKey, wait.since))}
      >
        Starting
      </ButtonLink>
    );
  }
  return (
    <ButtonLink
      variant={primary ? "primary" : "secondary"}
      size={size}
      icon={<SparkIcon />}
      aria-label={`Send ${ticketKey} to Autopilot`}
      {...routeTo(sendPath(ticketKey))}
    >
      Send to Autopilot
    </ButtonLink>
  );
}
