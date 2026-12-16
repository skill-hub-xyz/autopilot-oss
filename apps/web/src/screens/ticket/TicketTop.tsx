import type { ReactNode } from "react";
import { ChevronLeftIcon } from "../../components/icons";
import { Link, cameFrom, goBack, isPlainClick, pathTo } from "../../lib/router";
import { PATHS, isReady, routeFor } from "../../routes";
import "../../components/tabs.css";
import "./ticket-top.css";

/**
 * A ticket has two pages, and they are one place with two sides:
 *
 * - its **ticket page** (/features/:key) is the ticket's home. Every answer and action is taken
 *   there: Claude's questions and plan, changes asked for, the merge, Try again, taking it off
 *   Autopilot. So whatever needs the person leads there: Home's Needs you cards, an alert,
 *   Development's Merge and Answer, and the run page's own next step.
 * - its **run page** (/run/:ticket) is the live view: the run as it goes, and its last run
 *   after. So watching leads there: Watch live, a Start, a ticket just sent.
 *
 * Both carry this top: the way back, the ticket and how it stands over its title, the page's
 * own actions, and the switch between the two, which is there in every state of either page.
 * Switching does not add to the browser's history, so Back, the browser's and the page's own,
 * leaves the ticket for where it was opened from.
 */
export type TicketSide = "ticket" | "run";

/** The ticket's own page. */
export const ticketPath = (key: string) => pathTo(PATHS.feature, { key });
/** The ticket's live view. */
export const runPath = (key: string) => pathTo(PATHS.run, { ticket: key });

/** The name of the page an address opens, as its way back says it: "Home", "Run log", "ENG-12". */
function nameOf(path: string): string | null {
  const found = routeFor(path.split(/[?#]/)[0] ?? "");
  return found === null ? null : (found.route.title(found.params).split(" · ")[0] ?? null);
}

/**
 * The way back: to the page this one was opened from, by its name, as the browser's Back goes.
 * A page opened from none (by its address, from an alert, in a new tab) goes to Development,
 * whose list has every ticket of Autopilot's.
 */
function Back() {
  const from = cameFrom();
  const name = from === null ? null : nameOf(from);
  if (from !== null && name !== null) {
    return (
      <a
        className="ticket-top__back"
        href={from}
        onClick={(event) => {
          if (!isPlainClick(event)) return;
          event.preventDefault();
          goBack(PATHS.development);
        }}
      >
        <ChevronLeftIcon />
        <span>
          <span className="visually-hidden">Back to</span> {name}
        </span>
      </a>
    );
  }
  if (!isReady(PATHS.development)) return null;
  return (
    <Link className="ticket-top__back" href={PATHS.development}>
      <ChevronLeftIcon />
      <span>
        <span className="visually-hidden">Back to</span> Development
      </span>
    </Link>
  );
}

const SIDES: readonly { side: TicketSide; label: string; path: (key: string) => string }[] = [
  { side: "ticket", label: "Ticket", path: ticketPath },
  { side: "run", label: "Run", path: runPath },
];

/** Ticket | Run: the ticket's two pages, as links that look like the app's tabs. */
function Switch({ ticketKey, on }: { ticketKey: string; on: TicketSide }) {
  if (!isReady(PATHS.feature) || !isReady(PATHS.run)) return null;
  return (
    <nav className="tabs ticket-top__switch" aria-label={`Pages of ${ticketKey}`}>
      {SIDES.map(({ side, label, path }) => (
        <Link key={side} className="tabs__tab" href={path(ticketKey)} replace aria-current={side === on ? "page" : undefined}>
          {label}
        </Link>
      ))}
    </nav>
  );
}

/**
 * The top of both of a ticket's pages. `title` left out: the page's heading is its content's
 * own, as the Send sheet's is, and only the way back and the switch show.
 */
export function TicketTop({
  ticketKey,
  on,
  title,
  meta,
  children,
}: {
  ticketKey: string;
  /** Which of the two pages this is. */
  on: TicketSide;
  title?: string;
  /** Over the title: the ticket in Linear, how it stands, how old that is. */
  meta?: ReactNode;
  /** On the right: the page's own actions. */
  children?: ReactNode;
}) {
  const actions = children !== undefined && children !== null && children !== false;
  return (
    <div className="ticket-top">
      <Back />
      {title !== undefined && (
        <header className="ticket-top__header">
          <div className="ticket-top__start">
            {meta !== undefined && <div className="ticket-top__meta">{meta}</div>}
            <h1 className="page-title">{title}</h1>
          </div>
          {actions && <div className="ticket-top__end">{children}</div>}
        </header>
      )}
      <Switch ticketKey={ticketKey} on={on} />
    </div>
  );
}
