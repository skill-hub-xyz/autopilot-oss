import { Fragment, type ReactNode } from "react";
import { useSignedIn } from "../api/signed-in";
import type { HeldBlocker, HeldWord } from "../api/types";
import { Button, ButtonLink } from "../components/Button";
import { Card } from "../components/Card";
import { ExternalLink } from "../components/ExternalLink";
import { StatusMark } from "../components/StatusPill";
import { Link, pathTo, routeTo } from "../lib/router";
import { PATHS, isReady } from "../routes";
import "./feature/feature.css";

/**
 * A ticket Autopilot holds because Linear has it as blocked by tickets whose change is not in
 * yet. Home, Development, the ticket's page and its run page say it in the same words: what it
 * waits for, a circle of tickets that wait for one another, or its turn once nothing blocks it.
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
  if (merge.length === 0 && done.length === 0) return <>Waits for the tickets that block it in Linear.</>;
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
export const startsByItself = (held: HeldWord) => held.circle === null || held.circle.length <= 1;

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
  return (
    <Card title="Waiting to start">
      <p className="feature-text">
        <HeldLine held={held} ticketKey={ticketKey} />
      </p>
      <p className="caption">
        {alone
          ? "Linear has it as blocked, so no run starts on it. It starts by itself within a few minutes of nothing blocking it."
          : "Linear has these tickets as blocking one another. Start this one if it can go first."}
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
