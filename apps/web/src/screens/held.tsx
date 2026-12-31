import { Fragment, useState, type ReactNode } from "react";
import { useSignedIn } from "../api/signed-in";
import type { HeldBlocker, HeldWord } from "../api/types";
import { Button, ButtonLink } from "../components/Button";
import { Card } from "../components/Card";
import { ExternalLink } from "../components/ExternalLink";
import { StatusMark } from "../components/StatusPill";
import { Link, pathTo, routeTo } from "../lib/router";
import { PATHS, isReady } from "../routes";
import { PlusIcon } from "../components/icons";
import { addWait, removeWait } from "./queue/api";
import { WaitRows, useChange } from "./queue/Queue";
import { WaitPicker } from "./queue/WaitPicker";
import "./feature/feature.css";

/**
 * A ticket Autopilot holds because it waits for tickets whose change is not in yet: blocked in
 * Linear, or set in Autopilot to start after them. Home, Development, the ticket's page and its
 * run page say it in the same words: what it waits for, a circle of tickets that wait for one
 * another, or its turn once nothing holds it.
 */

/** The team part of a key: "ENG" of "ENG-633". */
const teamOf = (key: string) => key.replace(/-\d+$/, "");

/** A blocker: its page here when it is one of the team's tickets, else Linear's. */
function BlockerLink({ blocker, from }: { blocker: Pick<HeldBlocker, "key" | "url">; from: string }) {
  if (teamOf(blocker.key) === teamOf(from) && isReady(PATHS.feature)) {
    return (
      <Link className="text-link" href={pathTo(PATHS.feature, { key: blocker.key })}>
        {blocker.key}
      </Link>
    );
  }
  return <ExternalLink href={blocker.url}>{blocker.key}</ExternalLink>;
}

/** "A", "A and B", "A, B and C", each a node of its own. */
function listed(items: readonly ReactNode[]): ReactNode {
  return items.map((item, index) => (
    <Fragment key={index}>
      {index > 0 && (index === items.length - 1 ? " and " : ", ")}
      {item}
    </Fragment>
  ));
}

/** Where a person adds their own Claude token: Settings, Your account (an admin's has a tab of its own). */
export function ownTokenPath(role: "admin" | "member"): string {
  return role === "admin" ? `${PATHS.settings}?tab=account#claude-token` : `${PATHS.settings}#claude-token`;
}

/** Whether the ticket waits for the signed-in person's own Claude token. */
export function waitsForMyToken(held: HeldWord, login: string | null | undefined): boolean {
  return held.turn === "token" && !!login && held.token?.login?.toLowerCase() === login.toLowerCase();
}

/** What the ticket waits for, in one sentence, its blockers linked. */
export function HeldLine({ held, ticketKey }: { held: HeldWord; ticketKey: string }) {
  const me = useSignedIn();
  if (held.turn === "token") {
    if (waitsForMyToken(held, me?.login)) {
      return (
        <>
          Needs your Claude token: your runs use your own plan.{" "}
          <Link className="text-link" href={ownTokenPath(me?.role ?? "member")}>
            Add your Claude token
          </Link>{" "}
          and it starts by itself.
        </>
      );
    }
    const whose = held.token?.login ?? "its person";
    return <>Needs a Claude token: it waits for {whose} to add theirs in Settings, Your account, then starts by itself.</>;
  }
  // Sent with others to Let Autopilot decide: its order first.
  if (held.ordering === "working") {
    return <>Sent with other tickets: Autopilot is working out their order. It starts in a couple of minutes, unless it must wait for another to merge.</>;
  }
  if (held.ordering === "failed") {
    return <>Sent with other tickets, and Autopilot could not work out their order, so nothing starts it by itself. Try again, or start them together, in the Queue.</>;
  }
  if (held.circle !== null && held.circle.length > 1) {
    const others = held.circle.filter((key) => key !== ticketKey);
    const byKey = new Map(held.blockers.map((blocker) => [blocker.key, blocker]));
    const links = others.map((key) => <BlockerLink key={key} blocker={byKey.get(key) ?? { key, url: "" }} from={ticketKey} />);
    return (
      <>
        {others.length === 1 ? (
          <>It and {links[0]} wait for each other, so neither starts by itself.</>
        ) : (
          <>It and {listed(links)} wait for one another, so none starts by itself.</>
        )}{" "}
        Start one of them anyway.
      </>
    );
  }
  if (held.turn === "paused") return <>Nothing blocks it any more. It starts once Autopilot is resumed.</>;
  if (held.turn === "busy") return <>Nothing blocks it any more. It starts when an agent slot is free.</>;
  const link = (blocker: HeldBlocker) => <BlockerLink key={blocker.key} blocker={blocker} from={ticketKey} />;
  const merge = held.blockers.filter((blocker) => blocker.waits === "merge");
  const done = held.blockers.filter((blocker) => blocker.waits === "done");
  if (merge.length === 0 && done.length === 0) return <>Waits for the tickets it starts after.</>;
  return (
    <>
      Waits for{" "}
      {merge.length > 0 && <>{listed(merge.map(link))} to merge</>}
      {merge.length > 0 && done.length > 0 && ", and for "}
      {done.length > 0 && <>{listed(done.map(link))} to be done in Linear</>}.
    </>
  );
}

/** Whether it starts by itself: not in a circle. */
export const startsByItself = (held: HeldWord) => held.ordering !== "failed" && (held.circle === null || held.circle.length <= 1);

/** How a held ticket's state reads at the top of its page, in the place of its last state. */
export const HeldPill = () => <StatusMark tone="neutral" label="Held" variant="pill" />;

/**
 * Waiting to start, on the ticket's page and its run page alike: what it waits for, whether it
 * starts by itself, and Start anyway where `onStart` is given. `starting`: the press is on its way.
 */
export function HeldCard({
  held,
  ticketKey,
  starting,
  disabled = false,
  onStart,
}: {
  held: HeldWord;
  ticketKey: string;
  starting: boolean;
  disabled?: boolean;
  onStart?: () => void;
}) {
  const me = useSignedIn();
  if (held.turn === "token") {
    const mine = waitsForMyToken(held, me?.login);
    return (
      <Card title="Needs a Claude token">
        <p className="feature-text">
          {mine ? "It waits for your own Claude token, and starts by itself once you add it." : <HeldLine held={held} ticketKey={ticketKey} />}
        </p>
        <p className="caption">
          {mine
            ? "A Claude plan is one person's, so runs on your tickets use your own token. Nothing starts until it is added."
            : `A Claude plan is one person's, so runs on ${held.token?.login ?? "their"}${held.token?.login ? "'s" : ""} tickets use their own token. Nothing starts until they add it.`}
        </p>
        {mine && (
          <div className="feature-confirm__actions">
            <ButtonLink variant="primary" size="compact" {...routeTo(ownTokenPath(me?.role ?? "member"))}>
              Add your Claude token
            </ButtonLink>
          </div>
        )}
      </Card>
    );
  }
  const alone = startsByItself(held);
  // Waiting for tickets: each one listed, with where the wait was set and how to take it off.
  if (held.turn === null && (held.blockers.length > 0 || (held.setAside ?? []).length > 0)) {
    return <WaitingCard held={held} ticketKey={ticketKey} starting={starting} disabled={disabled} onStart={onStart} />;
  }
  return (
    <Card title="Waiting to start">
      <p className="feature-text">
        <HeldLine held={held} ticketKey={ticketKey} />
      </p>

      {onStart !== undefined && (
        <div className="feature-confirm__actions">
          <Button variant={alone ? "secondary" : "primary"} disabled={disabled || starting} onClick={onStart}>
            {starting ? "Starting" : "Start anyway"}
          </Button>
        </div>
      )}
    </Card>
  );
}

/**
 * Waiting to start, for a ticket that waits for tickets: each one, where the wait was set (in
 * Autopilot, by whom and when; or a block in Linear), Remove for one set in Autopilot, Don't wait
 * for it for a block in Linear and Wait for it again for one not waited for, Add a wait, Start
 * anyway, and the way to the Queue, where it shows among the others.
 */
function WaitingCard({
  held,
  ticketKey,
  starting,
  disabled,
  onStart,
}: {
  held: HeldWord;
  ticketKey: string;
  starting: boolean;
  disabled: boolean;
  onStart?: () => void;
}) {
  const [adding, setAdding] = useState(false);
  const { said, busy, act } = useChange();
  const canChange = onStart !== undefined;
  const alone = startsByItself(held);
  const linear = held.blockers.some((wait) => wait.from === undefined || wait.from.where === "linear") || (held.setAside ?? []).length > 0;
  return (
    <Card
      title="Waiting to start"
      end={
        <Link className="text-link" href={`${PATHS.development}?tab=queue`}>
          See it in the Queue
        </Link>
      }
    >
      <p className="feature-text">
        <HeldLine held={held} ticketKey={ticketKey} />
        {alone && held.blockers.length > 0 && " It starts by itself within a few minutes of the last one finishing."}
      </p>
      <WaitRows
        ticketKey={ticketKey}
        waits={held.blockers.map((wait) => ({ key: wait.key, title: wait.title, url: wait.url, from: wait.from ?? { where: "linear" } }))}
        setAside={held.setAside ?? []}
        now={Date.now()}
        canChange={canChange}
        busy={busy || disabled}
        act={act}
        page
      />
      {linear && (
        <p className="caption">
          Don't wait for it changes nothing in Linear: Linear still shows the block, and Autopilot starts the ticket without waiting for it.
        </p>
      )}
      {canChange && (
        <div className="feature-confirm__actions">
          {adding ? (
            <WaitPicker
              forKey={ticketKey}
              picked={held.blockers.map((wait) => wait.key)}
              label={`Add a wait to ${ticketKey}`}
              note={`${ticketKey} starts once every ticket ticked has merged.`}
              onToggle={(key, on) =>
                act(on ? addWait(ticketKey, key) : removeWait(ticketKey, key), on ? `${ticketKey} starts after ${key} too.` : `${ticketKey} no longer waits for ${key}.`)
              }
              onClose={() => setAdding(false)}
            />
          ) : (
            <Button variant="tertiary" size="compact" icon={<PlusIcon />} disabled={busy} onClick={() => setAdding(true)}>
              Add a wait
            </Button>
          )}
          <Button variant={alone ? "secondary" : "primary"} size="compact" disabled={disabled || starting || busy} onClick={onStart}>
            {starting ? "Starting" : "Start anyway"}
          </Button>
        </div>
      )}
      {said !== null && (
        <p className="caption" role="status">
          {said}
        </p>
      )}
    </Card>
  );
}
