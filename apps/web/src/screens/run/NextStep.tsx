import { readPendingAsk } from "@autopilot/core/screens";
import { useResource, type Resource } from "../../api/resource";
import type { FeatureDetail, TicketRuns } from "../../api/types";
import { ButtonLink } from "../../components/Button";
import { Card } from "../../components/Card";
import { DataAge } from "../../components/DataAge";
import { ExternalLink } from "../../components/ExternalLink";
import { routeTo } from "../../lib/router";
import { PATHS, isReady } from "../../routes";
import { featureKey, getFeature, tryAgain } from "../development/api";
import { shortName } from "../development/labels";
import { PostForm } from "../feature/parts";
import { ticketPath } from "../ticket/TicketTop";
import "../feature/feature.css";

/** How often the ticket is read again while the page shows what it waits for. */
const REFRESH_MS = 60_000;

/**
 * What a ticket with no run under way waits for, as its ticket page has it:
 * - `session`: its last run left its session's question, or its plan, for later.
 * - `answer`: its last run stopped to ask, on the ticket in Linear. `here`: the answer may be
 *   posted from Autopilot; otherwise the ticket has more comments than Autopilot reads.
 * - `merge`: every open pull request may be merged now.
 * - `stopped`: it stopped for another reason. `retry`: it may be tried again.
 * - `review`: its pull requests are open, and the merge waits for something.
 * - `fix`: Claude fixes, or has fixed and merges, a pull request's merge conflicts: an agent's
 *   work with no run, its steps on the ticket's page.
 */
export type Step =
  | { kind: "session"; plan: boolean }
  | { kind: "answer"; questions: readonly string[]; here: boolean }
  | { kind: "merge"; pulls: readonly string[] }
  | { kind: "stopped"; why: string; retry: boolean }
  | { kind: "review"; wait: string }
  | { kind: "fix"; line: string };

/** The ticket's next step, in the order its ticket page puts them; null when it waits for nothing. */
export function stepOf(detail: FeatureDetail | null): Step | null {
  if (detail === null) return null;
  const fix = detail.conflicts;
  if (fix !== undefined && (fix.state === "fixing" || fix.state === "merging")) return { kind: "fix", line: fix.line };
  // The ask of a session, as the ticket's page reads it: of one of the ticket's own runs.
  const read = detail.pending ? readPendingAsk(detail.pending) : null;
  if (read !== null && detail.runs.some((run) => run.runId === read.runId)) return { kind: "session", plan: read.kind === "plan" };
  if (detail.questions.length > 0) return { kind: "answer", questions: detail.questions, here: detail.can.answer };
  if (detail.can.merge.length > 0) {
    return { kind: "merge", pulls: detail.can.merge.map((pull) => `${shortName(pull.repo)} #${pull.number}`) };
  }
  // Older APIs leave `retry` out.
  if (detail.stopped !== null) return { kind: "stopped", why: detail.stopped, retry: detail.can.retry === true };
  if (detail.can.mergeWait !== null) return { kind: "review", wait: detail.can.mergeWait };
  return null;
}

const TITLE: Record<Step["kind"], string> = {
  session: "Claude needs you",
  answer: "Claude needs you",
  merge: "Ready to merge",
  stopped: "No run under way",
  review: "No run under way",
  fix: "No run under way",
};

/** "a", "a and b", "a, b and c". */
const listed = (names: readonly string[]) =>
  names.length < 2 ? names.join("") : `${names.slice(0, -1).join(", ")} and ${names.at(-1)}`;

/**
 * A ticket with no run under way, on its run page: what it waits for now, said in the card over
 * its last run, with the way to it. The run page is the live view, and the ticket's page takes
 * every answer and action, so the button leads there: to answer what a run asked, as a session
 * or on the ticket, to review and merge, to see why it stopped. A ticket that stopped can also be tried again from
 * here, as before. One that waits for nothing says only that nothing is running.
 */
export function NextStep({
  ticket,
  runs,
  now,
  onStarted,
  reviewer = false,
}: {
  ticket: TicketRuns["ticket"];
  runs: Resource<TicketRuns>;
  now?: number;
  onStarted: (already: boolean) => void;
  /** One of the ticket's reviewers reads it: what it waits for, and nothing to answer or try again. */
  reviewer?: boolean;
}) {
  const feature = useResource(featureKey(ticket.key), (signal) => getFeature(ticket.key, signal), { refreshMs: REFRESH_MS });
  const step = stepOf(feature.data);
  const clock = now === undefined ? undefined : () => now;
  const page = isReady(PATHS.feature) ? ticketPath(ticket.key) : null;
  // The two pages are one place: going from one to the other adds nothing to the way back.
  const to = (label: string, variant: "primary" | "secondary" | "tertiary") =>
    page !== null && (
      <p className="run-next__action">
        <ButtonLink variant={variant} {...routeTo(page, { replace: true })}>
          {label}
        </ButtonLink>
      </p>
    );

  if (step === null) {
    return (
      <Card title="No run under way" end={<DataAge at={runs.at} failed={runs.error !== null} now={clock} />}>
        <p className="run-quiet">{`Nothing is running on ${ticket.key} now. Its last run is below.`}</p>
      </Card>
    );
  }

  const retry = async (text: string, postKey: string) => {
    await tryAgain(ticket.key, text, postKey);
    feature.reload();
    onStarted(true);
  };
  return (
    <Card
      title={reviewer && (step.kind === "session" || step.kind === "answer") ? "Claude needs the ticket's person" : TITLE[step.kind]}
      tone={step.kind === "stopped" || step.kind === "review" || step.kind === "fix" ? "plain" : "tint"}
      end={<DataAge at={feature.data?.generatedAt ?? null} failed={feature.error !== null} now={clock} />}
    >
      <div className="run-next">
        {step.kind === "session" && (
          <>
            {reviewer ? (
              <p>
                {step.plan
                  ? "Claude's plan waits for the ticket's person's OK. The run starts again once it has it."
                  : "Claude asked, and waits for the ticket's person's answer. The run starts again once it has it."}
              </p>
            ) : (
              <>
                <p>
                  {step.plan
                    ? "Claude's plan waits for your OK. The run starts again once it has it."
                    : "Claude asked, and waits for your answer. The run starts again once it has it."}
                  {" It is taken on the ticket's page, and at the end of the last run's stream below."}
                </p>
                {to(step.plan ? "Review the plan" : "Answer", "primary")}
              </>
            )}
          </>
        )}
        {step.kind === "answer" && (
          <>
            <p>
              {reviewer
                ? "The last run stopped to ask. Autopilot starts again once the ticket's person answers."
                : "The last run stopped to ask. Autopilot starts again once it has the answer."}
            </p>
            <ol className="feature-questions run-next__questions">
              {step.questions.map((question) => (
                <li key={question}>{question}</li>
              ))}
            </ol>
            {reviewer ? null : step.here ? (
              to("Answer", "primary")
            ) : (
              <p>
                {"This ticket has more comments than Autopilot reads: "}
                <ExternalLink href={ticket.url}>answer in Linear</ExternalLink>.
              </p>
            )}
          </>
        )}
        {step.kind === "merge" && (
          <>
            <p>{`${listed(step.pulls)} can be merged now. What changed, the checks and the review are on the ticket's page, with the merge.`}</p>
            {to("Review and merge", "primary")}
          </>
        )}
        {step.kind === "stopped" && (
          <>
            <p className="run-quiet">{`Stopped: ${step.why}`}</p>
            {step.retry && !reviewer && (
              <PostForm
                optional
                label="Anything Claude should know? (optional)"
                button="Try again"
                hint="What you write goes to the ticket, and Autopilot starts again with it. Leave it empty to try again as it is."
                onPost={retry}
              />
            )}
            {to("See why it stopped", "tertiary")}
          </>
        )}
        {step.kind === "fix" && (
          <>
            <p className="run-quiet">{`${step.line}. Autopilot does this without a run, so nothing shows here: the steps are on the ticket's page.`}</p>
            {to("See the steps", "secondary")}
          </>
        )}
        {step.kind === "review" && (
          <>
            <p className="run-quiet">{`Nothing is running on ${ticket.key} now. The merge waits. ${step.wait}`}</p>
            {to("Review", "secondary")}
          </>
        )}
      </div>
    </Card>
  );
}
