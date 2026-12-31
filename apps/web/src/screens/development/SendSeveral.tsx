import { Fragment, useId, useState } from "react";
import type { ClaudeChoice } from "@autopilot/core/screens";
import { ApiError, SignedOutError, sendTicket } from "../../api/client";
import type { TeamTicketRow } from "../../api/types";
import { Button } from "../../components/Button";
import { RepoChip } from "../../components/Chip";
import { ArrowDownIcon, ArrowUpIcon, SparkIcon } from "../../components/icons";
import { pickIn, useModels } from "../../lib/models";
import { useShell } from "../../shell/useShell";
import { unbroken } from "../queue/Queue";
import { actOnBatch, makeBatch } from "../queue/api";
import { ClaudePicker } from "../send/ClaudePicker";
import "../send/send-sheet.css";
import "./several.css";
import "../queue/ordering.css";

/** At most this many tickets go in one send. */
export const SEVERAL_LIMIT = 20;

/**
 * Tickets ticked in Development's Tickets tab, in the order they will go, and how: Autopilot works
 * out which must wait for another ("auto", the default), all together, or each after the one before.
 */
export interface SendingSeveral {
  tickets: readonly TeamTicketRow[];
  order: "auto" | "together" | "in_order";
}

/** "3 tickets". */
const count = (n: number) => (n === 1 ? "1 ticket" : `${n} tickets`);

/**
 * The bar under the Tickets list while tickets are ticked: how many, Send them and Clear. It stays
 * at the bottom of the screen while the list goes on below it, as Security's does.
 */
export function SendBarSeveral({ count: ticked, onSend, onClear }: { count: number; onSend(): void; onClear(): void }) {
  const over = ticked > SEVERAL_LIMIT;
  return (
    <div className="dev-send-dock">
      <div className="dev-send" role="group" aria-label="Ticked tickets">
        <p className="dev-send__count">
          <span className="dev-send__strong">{count(ticked)} ticked</span>
          <span className="caption">
            {over ? `At most ${SEVERAL_LIMIT} go in one send: untick ${ticked - SEVERAL_LIMIT}.` : "Autopilot can work out their order, or send them together, or in order."}
          </span>
        </p>
        <div className="dev-send__actions">
          <Button variant="primary" icon={<SparkIcon />} disabled={over} onClick={onSend}>
            {`Send ${count(ticked)}`}
          </Button>
          <Button variant="ghost" onClick={onClear}>
            Clear
          </Button>
        </div>
      </div>
    </div>
  );
}

/** What came of one ticket of a send: on its way, sent, or not sent and why. */
interface SentOne {
  key: string;
  sent: boolean | null;
  /** In the person's words: "Sent: it starts now.", "Sent: it waits for ENG-971 to merge…", or why it was not sent. */
  said: string;
}

/**
 * Sends the tickets one by one, each as a single Send sends it (the same checks, the same words),
 * In order each with the one before it to start after. `told` hears each ticket's outcome as it
 * comes. In order stops at the first that is not sent: the ones after it are not sent, as they
 * would have nothing to start after. Together, the others still go.
 *
 * Let Autopilot decide: a batch first, which each Send names, so each is held until their order is
 * known; then the server is told every one it could send is sent, and works their order out. A
 * batch that cannot be made sends none. Should the page close half way, the server works it out
 * with those sent two minutes on.
 */
export async function sendEach(
  keys: readonly string[],
  order: SendingSeveral["order"],
  claude: ClaudeChoice,
  told: (one: SentOne) => void,
): Promise<void> {
  if (order === "auto" && keys.length >= 2) return await sendBatch(keys, claude, told);
  let stopped: string | null = null;
  for (const [index, key] of keys.entries()) {
    const before = order === "in_order" && index > 0 ? keys[index - 1]! : null;
    if (stopped !== null) {
      told({ key, sent: false, said: `Not sent, as ${stopped} was not sent and it was to start after it.` });
      stopped = key;
      continue;
    }
    try {
      const { already } = await sendTicket(key, claude, before === null ? [] : [before]);
      told({
        key,
        sent: true,
        said: already ? "It was with Autopilot already." : before === null ? "Sent: it starts now." : `Sent: it waits for ${before} to merge, then starts by itself.`,
      });
    } catch (cause) {
      if (cause instanceof SignedOutError) throw cause;
      told({ key, sent: false, said: `Not sent. ${cause instanceof ApiError ? cause.message : "The request did not finish."}` });
      if (order === "in_order") stopped = key;
    }
  }
}

async function sendBatch(keys: readonly string[], claude: ClaudeChoice, told: (one: SentOne) => void): Promise<void> {
  let batch: string;
  try {
    batch = (await makeBatch(keys)).id;
  } catch (cause) {
    if (cause instanceof SignedOutError) throw cause;
    const said = `Not sent. ${cause instanceof ApiError ? cause.message : "The request did not finish."}`;
    for (const key of keys) told({ key, sent: false, said });
    return;
  }
  for (const key of keys) {
    try {
      const { already } = await sendTicket(key, claude, [], batch);
      // One that was with Autopilot already is in flight: it is not ordered with the others.
      told({ key, sent: true, said: already ? "It was with Autopilot already, so it is not ordered with the others." : "Sent: Autopilot is working out its place in the order." });
    } catch (cause) {
      if (cause instanceof SignedOutError) throw cause;
      told({ key, sent: false, said: `Not sent. ${cause instanceof ApiError ? cause.message : "The request did not finish."}` });
    }
  }
  // Their order is worked out now. Not heard: the server works it out by itself two minutes on.
  await actOnBatch(batch, "sent").catch((cause: unknown) => {
    if (cause instanceof SignedOutError) throw cause;
  });
}

/**
 * What happens next, in the Send sheet's words, for the tickets and the way they go. `merges`:
 * Settings, Runs has Merge automatically on, so the last line says who merges as the Send sheet does.
 */
export function nextSteps(tickets: readonly TeamTicketRow[], order: SendingSeveral["order"], merges = false): string[] {
  const keys = tickets.map((row) => row.key);
  const each = "Each is a run as a single Send starts it: Claude asks you on its page when anything is unclear, and Codex reviews its plan and its pull request.";
  if (order === "auto" && keys.length >= 2) {
    return [
      `Autopilot reads the ${keys.length} tickets, the code and the tickets already in flight, and works out which must wait for another to merge. That takes a couple of minutes, so the first ones start that much later.`,
      "The ones nothing holds then start side by side. The rest wait in the Queue, each saying why, and start by themselves once what they need has merged.",
      each,
      merges ? "Autopilot merges each once Codex has approved the code and every check has passed; anything else waits for you." : "Nothing merges without you.",
    ];
  }
  if (order !== "in_order" || keys.length < 2) {
    return [
      `All ${keys.length} start now, each in a worker of its own, side by side as agent slots allow.`,
      each,
      merges ? "Autopilot merges each once Codex has approved the code and every check has passed; anything else waits for you." : "Nothing merges without you.",
    ];
  }
  const after = keys.slice(1).map((key, index) => (index === 0 ? `${key} waits in the Queue until ${keys[0]} has merged, then starts by itself` : `${key} waits for ${keys[index]}`));
  return [
    `${keys[0]} starts now. ${after.join("; ")}.`,
    each,
    merges
      ? "Autopilot merges each once Codex has approved the code and every check has passed, and the next one starts then; anything else waits for you."
      : "Nothing merges without you: the next one starts only once the one before it has merged.",
  ];
}

/**
 * Several tickets sent in one go: the tickets in order, Together or In order, the model and effort
 * for all of them, and one Send. In order, the order can be changed here: each starts after the
 * one above it has merged. Each goes out as a single Send sends it, one by one (sendEach), with
 * the same checks, its outcome shown as it comes; one that cannot be sent is named with why, and
 * in order, the ones after it are not sent.
 */
export function SendSeveral({
  sending,
  onChange,
  onDone,
  onQueue,
}: {
  sending: SendingSeveral;
  onChange(next: SendingSeveral): void;
  /** Shows the Queue, where the tickets sent now stand. */
  onQueue(): void;
  /** `sent`: the send went, so the ticks are cleared. */
  onDone(sent: boolean): void;
}) {
  const headingId = useId();
  const shell = useShell();
  const models = useModels();
  const [claude, setClaude] = useState<ClaudeChoice>(() => ({ ...models.claude.default }));
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState<SentOne[] | null>(null);
  const { tickets, order } = sending;
  const inOrder = order === "in_order";
  const decide = order === "auto";
  const move = (index: number, by: -1 | 1) => {
    const next = [...tickets];
    const [one] = next.splice(index, 1);
    next.splice(index + by, 0, one!);
    onChange({ ...sending, tickets: next });
  };
  const slots = shell.data?.slots ?? null;
  const slotLine = inOrder
    ? "Uses 1 agent slot at a time on your Claude subscription, as one ticket runs after another."
    : decide
      ? `Uses 1 agent slot for a couple of minutes to work out the order, then up to ${tickets.length} at once on your Claude subscription, as the order allows.`
      : `Uses ${tickets.length} agent slots on your Claude subscription while they run.${slots?.total === null ? ` ${slots.used} in use now, with no limit on runs at once.` : ""}`;

  const send = () => {
    setBusy(true);
    const keys = tickets.map((row) => row.key);
    setResult(keys.map((key) => ({ key, sent: null, said: "Sending" })));
    let all: SentOne[] = [];
    sendEach(keys, order, pickIn(models, claude), (one) => {
      all = [...all.filter((each) => each.key !== one.key), one];
      setResult((now) => (now ?? []).map((each) => (each.key === one.key ? one : each)));
    }).then(
      () => {
        setBusy(false);
        // Autopilot works out their order: the Queue says how it goes, so it shows at once.
        if (decide && all.length === keys.length && all.every((one) => one.sent === true)) onQueue();
      },
      // The session ended: the sign-in screen is already on its way.
      () => undefined,
    );
  };
  const sent = result?.filter((one) => one.sent === true).length ?? 0;

  return (
    <section className="send-sheet several" aria-labelledby={headingId}>
      <div className="send-sheet__head">
        <span className="send-sheet__ticket">{`${count(tickets.length)} from Linear, ticked in Tickets`}</span>
        <h2 className="send-sheet__title" id={headingId}>
          {`Send ${count(tickets.length)} to Autopilot`}
        </h2>
      </div>

      <fieldset className="several__how" data-ways="3" disabled={busy || result !== null}>
        <legend className="send-sheet__subtitle">How they go</legend>
        <label className="several__choice" data-on={decide || undefined}>
          <input type="radio" name={`${headingId}-order`} checked={decide} onChange={() => onChange({ ...sending, order: "auto" })} />
          <span className="several__choice-words">
            <span className="several__choice-name several__choice-name--agent">
              Let Autopilot decide
              <SparkIcon />
            </span>
            <span className="caption">It reads the tickets and the code, and finds which must wait for another to merge. The rest start together.</span>
          </span>
        </label>
        <label className="several__choice" data-on={order === "together" || undefined}>
          <input type="radio" name={`${headingId}-order`} checked={order === "together"} onChange={() => onChange({ ...sending, order: "together" })} />
          <span className="several__choice-words">
            <span className="several__choice-name">Together</span>
            <span className="caption">They run side by side, as agent slots allow.</span>
          </span>
        </label>
        <label className="several__choice" data-on={inOrder || undefined}>
          <input type="radio" name={`${headingId}-order`} checked={inOrder} onChange={() => onChange({ ...sending, order: "in_order" })} />
          <span className="several__choice-words">
            <span className="several__choice-name">In order</span>
            <span className="caption">Each starts after the one before it has merged.</span>
          </span>
        </label>
      </fieldset>

      <div className="several__tickets">
        <h3 className="send-sheet__subtitle">{inOrder ? "In this order" : "The tickets"}</h3>
        <ol className="several__list" data-order={inOrder ? order : "together"}>
          {tickets.map((row, index) => (
            <Fragment key={row.key}>
              {inOrder && index > 0 && (
                <li className="several__then" aria-hidden="true">
                  <span className="several__line" />
                  <span className="caption">{`then, once ${tickets[index - 1]!.key} has merged`}</span>
                </li>
              )}
              <li className="several__row">
                <span className="several__n" aria-hidden="true">
                  {inOrder ? index + 1 : ""}
                </span>
                <span className="several__words">
                  <span className="several__key">{row.key}</span>
                  <span className="several__title">{row.title}</span>
                </span>
                <RepoChip repo={row.repo} />
                {inOrder && (
                  <span className="several__move">
                    <Button variant="ghost" size="compact" icon={<ArrowUpIcon />} disabled={index === 0 || busy || result !== null} onClick={() => move(index, -1)}>
                      <span className="visually-hidden">{`Move ${row.key} up`}</span>
                    </Button>
                    <Button
                      variant="ghost"
                      size="compact"
                      icon={<ArrowDownIcon />}
                      disabled={index === tickets.length - 1 || busy || result !== null}
                      onClick={() => move(index, 1)}
                    >
                      <span className="visually-hidden">{`Move ${row.key} down`}</span>
                    </Button>
                  </span>
                )}
              </li>
            </Fragment>
          ))}
        </ol>
      </div>

      {result === null ? (
        <>
          <div className="send-sheet__next">
            <h3 className="send-sheet__subtitle">What happens next</h3>
            <ol className="send-sheet__steps">
              {nextSteps(tickets, order, shell.data?.runAuto?.autoMerge === true).map((step) => (
                <li key={step}>{unbroken(step)}</li>
              ))}
            </ol>
          </div>
          <p className="send-sheet__slots">{slotLine}</p>
          <div className="send-sheet__actions">
            <Button variant="primary" icon={<SparkIcon />} aria-disabled={busy || undefined} onClick={busy ? undefined : send}>
              {busy ? "Sending" : `Send ${count(tickets.length)}`}
            </Button>
            <Button variant="ghost" onClick={() => onDone(false)}>
              Cancel
            </Button>
            <ClaudePicker value={claude} onChange={setClaude} skills={null} disabled={busy} />
          </div>
          <p className="send-sheet__skill">{`The model and effort are for all ${tickets.length}.`}</p>
        </>
      ) : (
        <div className="several__result" role="status">
          <p className="send-sheet__subtitle">
            {busy ? `Sending ${count(tickets.length)}, one after another` : `${sent} of ${count(tickets.length)} sent`}
          </p>
          <ul className="several__said">
            {result.map((one) => (
              <li key={one.key} data-sent={one.sent === null ? "sending" : String(one.sent)}>
                <span className="several__key">{one.key}</span> {unbroken(one.said)}
              </li>
            ))}
          </ul>
          {busy && <p className="caption">Keep this page open until each is sent: one not sent yet when it closes is not sent.</p>}
          <div className="send-sheet__actions">
            <Button variant="primary" disabled={busy} onClick={onQueue}>
              See the Queue
            </Button>
            <Button variant="ghost" disabled={busy} onClick={() => onDone(sent > 0)}>
              Back to Tickets
            </Button>
          </div>
        </div>
      )}
    </section>
  );
}
