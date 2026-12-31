import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { ApiError, SignedOutError } from "../../api/client";
import { Button } from "../../components/Button";
import { RepoChip } from "../../components/Chip";
import { EmptyState } from "../../components/EmptyState";
import { MoreIcon, PlusIcon, QueueIcon } from "../../components/icons";
import { StatusMark } from "../../components/StatusPill";
import { formatAgo } from "../../lib/format";
import type { Tone } from "../../lib/labels";
import { Link, pathTo } from "../../lib/router";
import { PATHS } from "../../routes";
import { startAnyway } from "../development/api";
import type { QueueOrdering, QueuePage, QueueStands, QueueTicket, SetAsideWait, WaitChanged, WaitFrom } from "../../api/types";
import { addWait, changedWords, removeWait, setAsideWait, takeBackWait } from "./api";
import { columnName, layoutOf, linePath, loopPath } from "./layout";
import { OrderingLine, WhyLine, orderingGroupName, useDismissed } from "./Ordering";
import { WaitPicker } from "./WaitPicker";
import "./queue.css";

/** Each state's mark: the app's own words and colours, as Development and Home have them. */
const MARK: Record<QueueStands, { tone: Tone; label: string; pulse?: boolean }> = {
  held: { tone: "neutral", label: "Held" },
  turn: { tone: "neutral", label: "Held" },
  working: { tone: "primary", label: "Agent working", pulse: true },
  needs_you: { tone: "attention", label: "Needs you" },
  ready: { tone: "pending", label: "Ready to merge" },
  merged: { tone: "completed", label: "Merged" },
  done: { tone: "completed", label: "Done" },
  not_sent: { tone: "neutral", label: "Not started" },
  // Sent with Let Autopilot decide: something going, nothing alarming, until its order is known.
  ordering: { tone: "primary", label: "Ordering", pulse: true },
};

const markOf = (stands: QueueStands) => MARK[stands] ?? { tone: "neutral" as Tone, label: stands };

/** "A", "A and B", "A, B and C". */
export const listedKeys = (keys: readonly string[]) =>
  keys.length <= 1 ? (keys[0] ?? "") : `${keys.slice(0, -1).join(", ")} and ${keys[keys.length - 1]}`;

/**
 * Where a wait was set, so a person knows where to take it off: by a person in Autopilot, by
 * Autopilot itself when it worked out the order of tickets sent together (its why goes under, in
 * WhyLine), or a block in Linear.
 */
export function fromWords(from: WaitFrom | undefined, now: number): string {
  if (from === undefined || from.where === "linear") return "Blocked in Linear";
  if (from.where === "ordered") return `Set by Autopilot · ${formatAgo(from.at, now)}`;
  return `Set by ${from.by} · ${formatAgo(from.at, now)}`;
}

/** A block in Linear Autopilot was told not to wait for: who said so, and that Linear still shows it. */
export const asideWords = (aside: SetAsideWait, now: number) =>
  `Blocked in Linear · ${aside.by} said not to wait for it · ${formatAgo(aside.at, now)}`;

/** A circle's words, as the held ticket's own page has them. */
export const circleWords = (mates: readonly string[]) =>
  mates.length === 1 ? `It and ${mates[0]} wait for each other: neither starts by itself.` : `It and ${listedKeys(mates)} wait for one another: none starts by itself.`;

/** What one count of the summary says: "3 held", "2 need you". */
function summary(tickets: readonly QueueTicket[]): string {
  const count = (kinds: readonly QueueStands[]) => tickets.filter((ticket) => kinds.includes(ticket.stands)).length;
  const parts = [
    [count(["held", "turn"]), "held"],
    [count(["working"]), "working"],
    [count(["needs_you", "ready"]), "need you"],
    [count(["merged"]), "merged"],
    [count(["ordering"]), "being ordered"],
  ] as const;
  return parts
    .filter(([n]) => n > 0)
    .map(([n, words]) => (n === 1 && words === "need you" ? "1 needs you" : `${n} ${words}`))
    .join(" · ");
}

/** The Queue's card: the tickets in flight drawn as a workflow run's jobs, or one line when there are none. */
export function QueueCard({ page, now, end }: { page: QueuePage; now: number; end?: ReactNode }) {
  const [dismissed, dismiss] = useDismissed();
  // An ordered line goes once dismissed in this browser; the server drops it once every ticket started, or after a day.
  const orderings = (page.orderings ?? []).filter((ordering) => ordering.state !== "ordered" || !dismissed.has(ordering.id));
  if (page.tickets.length === 0) {
    return (
      <section className="ui-card queue-card" aria-label="Queue">
        <EmptyState
          icon={<QueueIcon />}
          line="Nothing is in the Queue"
          detail="It draws the tickets in flight and which start after which. Send a ticket with Start after, or tick several in Tickets and send them in order."
        />
      </section>
    );
  }
  return (
    <section className="ui-card queue-card" aria-labelledby="queue-title">
      <div className="ui-card__head">
        <h2 className="ui-card__title" id="queue-title">
          Queue
        </h2>
        <div className="ui-card__end">
          <p className="caption">{summary(page.tickets)}</p>
          {end}
        </div>
      </div>
      <p className="caption queue-card__lead">
        A line leads from a ticket to each one that starts after it, once it has merged. Tickets with no line in run side by side.
      </p>
      {orderings.map((ordering) => (
        <OrderingLine key={ordering.id} ordering={ordering} onDismiss={() => dismiss(ordering.id)} />
      ))}
      <QueueGraph tickets={page.tickets} orderings={page.orderings ?? []} now={now} />
    </section>
  );
}

interface Box {
  x: number;
  y: number;
  w: number;
  h: number;
}

/**
 * The drawing: columns of boxes, and the lines between them, drawn here as SVG under the boxes.
 * Tickets sent together whose order is not known yet stand apart, over it, in a group of their own.
 */
function QueueGraph({ tickets: all, orderings, now }: { tickets: readonly QueueTicket[]; orderings: readonly QueueOrdering[]; now: number }) {
  const [showAll, setShowAll] = useState(false);
  const unordered = orderings.filter((ordering) => ordering.state !== "ordered");
  const apart = new Set(unordered.flatMap((ordering) => ordering.keys));
  const tickets = all.filter((ticket) => !apart.has(ticket.key));
  const layout = layoutOf(tickets, showAll);
  const byKey = new Map(all.map((ticket) => [ticket.key, ticket]));
  const canvas = useRef<HTMLDivElement>(null);
  const [boxes, setBoxes] = useState<{ at: Map<string, Box>; gap: number; width: number; height: number; sideways: boolean } | null>(null);
  const [open, setOpen] = useState<string | null>(null);
  const [lit, setLit] = useState<string | null>(null);

  useLayoutEffect(() => {
    const root = canvas.current;
    if (!root) return;
    const measure = () => {
      const base = root.getBoundingClientRect();
      const at = new Map<string, Box>();
      root.querySelectorAll<HTMLElement>("[data-queue-key]").forEach((element) => {
        const rect = element.getBoundingClientRect();
        // The lines are drawn from the drawing's inside edge, under its border, and scroll with it.
        at.set(element.dataset.queueKey ?? "", {
          x: rect.left - base.left - root.clientLeft + root.scrollLeft,
          y: rect.top - base.top - root.clientTop,
          w: rect.width,
          h: rect.height,
        });
      });
      const list = root.querySelector<HTMLElement>(".queue__columns");
      const gap = list ? Number.parseFloat(getComputedStyle(list).columnGap) || 64 : 64;
      setBoxes({ at, gap, width: root.scrollWidth, height: root.scrollHeight, sideways: root.scrollWidth > root.clientWidth + 1 });
    };
    measure();
    const watch = new ResizeObserver(measure);
    watch.observe(root);
    root.querySelectorAll("[data-queue-key]").forEach((element) => watch.observe(element));
    return () => watch.disconnect();
  }, [all, showAll]);

  // The picked box's lines, or the hovered one's, stand out.
  const focus = open ?? lit;
  const last = layout.columns.length - 1;
  return (
    <div className="queue" ref={canvas} data-sideways={boxes?.sideways || undefined}>
      {unordered.map((ordering) => (
        <section key={ordering.id} className="queue-batch" data-state={ordering.state} aria-label={orderingGroupName(ordering)}>
          <h3 className="queue-batch__name">{orderingGroupName(ordering)}</h3>
          <ul className="queue-batch__tickets">
            {ordering.keys.flatMap((key) => {
              const ticket = byKey.get(key);
              return ticket === undefined
                ? []
                : [
                    <li key={key} className="queue-batch__slot">
                      <QueueBox ticket={ticket} now={now} circle={null} open={false} onOpen={() => undefined} menuAt="start" lookOf={(other) => byKey.get(other) ?? null} />
                    </li>,
                  ];
            })}
          </ul>
        </section>
      ))}
      {boxes !== null && (
        <svg className="queue__lines" width={boxes.width} height={boxes.height} aria-hidden="true">
          {/* The lines that stand out are drawn last, over the others where they share a stretch. */}
          {[...layout.lines]
            .sort((a, b) => Number(focus !== null && (a.from === focus || a.to === focus)) - Number(focus !== null && (b.from === focus || b.to === focus)))
            .map((line) => {
            const from = boxes.at.get(line.from);
            const to = boxes.at.get(line.to);
            if (!from || !to) return null;
            const x1 = from.x + from.w;
            const y1 = from.y + from.h / 2;
            const x2 = to.x;
            const y2 = to.y + to.h / 2;
            const on = focus !== null && (line.from === focus || line.to === focus);
            // A line of a circle that runs back, or between boxes one above the other, goes round by their right side.
            const back = x2 <= x1;
            const end = back ? to.x + to.w : x2;
            return (
              <g key={`${line.from}>${line.to}`} className="queue__line" data-lit={on || undefined} data-circle={line.circle || undefined}>
                <path d={back ? loopPath(x1, y1, end, y2, boxes.gap / 3) : linePath(x1, y1, x2, y2, Math.min(boxes.gap, x2 - x1))} />
                <circle cx={x1} cy={y1} r={3.5} />
                <circle cx={end} cy={y2} r={3.5} />
              </g>
            );
          })}
        </svg>
      )}
      <ol className="queue__columns">
        {layout.columns.map((column, index) => (
          <li key={index} className="queue__column">
            <h3 className="queue__column-name">
              {columnName(index)}
              <span className="caption"> · {ticketsWords(column.length + (index === 0 ? layout.folded : 0))}</span>
            </h3>
            <ul className="queue__tickets">
              {column.map((ticket) => (
                <li
                  key={ticket.key}
                  className="queue__slot"
                  // One grid for the whole drawing, so a row lines up across the columns and its lines run straight.
                  data-column={index + 1}
                  data-row={column.indexOf(ticket) + 1}
                  onPointerEnter={() => setLit(ticket.key)}
                  onPointerLeave={() => setLit(null)}
                >
                  <QueueBox
                    ticket={ticket}
                    now={now}
                    circle={layout.circle.get(ticket.key) ?? null}
                    open={open === ticket.key}
                    onOpen={(on) => setOpen(on ? ticket.key : null)}
                    menuAt={index === last && index > 0 ? "end" : "start"}
                    lookOf={(key) => byKey.get(key) ?? null}
                  />
                </li>
              ))}
              {index === 0 && (layout.folded > 0 || showAll) && layout.columns.length > 0 && (
                <li className="queue__slot queue__fold" data-column={1} data-row={column.length + 1}>
                  <Button variant="tertiary" size="compact" aria-expanded={showAll} onClick={() => setShowAll(!showAll)}>
                    {showAll ? "Show fewer" : `Show ${layout.folded} more`}
                  </Button>
                </li>
              )}
            </ul>
          </li>
        ))}
      </ol>
    </div>
  );
}

const ticketsWords = (n: number) => (n === 1 ? "1 ticket" : `${n} tickets`);

/** One ticket: key, repository, title, where it stands; its menu when it has not started. */
function QueueBox({
  ticket,
  now,
  circle,
  open,
  onOpen,
  menuAt,
  lookOf,
}: {
  ticket: QueueTicket;
  now: number;
  /** The others of its circle, when it waits in one. */
  circle: readonly string[] | null;
  open: boolean;
  onOpen(on: boolean): void;
  menuAt: "start" | "end";
  lookOf(key: string): QueueTicket | null;
}) {
  const mark = markOf(ticket.stands);
  const after = ticket.after.map((wait) => wait.key);
  return (
    <article
      className="queue-box"
      data-queue-key={ticket.key}
      data-stands={ticket.stands}
      data-picked={open || undefined}
      aria-label={`${ticket.key}: ${ticket.title}`}
    >
      <div className="queue-box__top">
        <span className="queue-box__key">{ticket.key}</span>
        <RepoChip repo={ticket.repo} />
        {ticket.canChange && (
          <button
            type="button"
            className="queue-box__more"
            aria-label={`What ${ticket.key} starts after, and Start anyway`}
            aria-expanded={open}
            onClick={() => onOpen(!open)}
          >
            <MoreIcon />
          </button>
        )}
      </div>
      <Link className="queue-box__title" href={pathTo(PATHS.feature, { key: ticket.key })} title={ticket.title}>
        {ticket.title}
      </Link>
      {/* A wait Autopilot set says why, under the title. */}
      {ticket.after.map((wait) => (
        <WhyLine key={wait.key} from={wait.from} />
      ))}
      <div className="queue-box__state">
        <StatusMark tone={mark.tone} label={mark.label} variant="pill" pulse={mark.pulse === true} />
        <span className="caption queue-box__detail">{unbroken(circle !== null ? circleWords(circle) : ticket.detail)}</span>
      </div>
      {/* The drawing's lines in words: read out, and shown where the columns are a list. */}
      {after.length > 0 && <p className="queue-box__after">{`Starts after ${listedKeys(after)}.`}</p>}
      {open && <BoxMenu ticket={ticket} now={now} at={menuAt} lookOf={lookOf} onClose={() => onOpen(false)} />}
    </article>
  );
}

/** A ticket's key is never cut at its dash at the end of a line: "ENG-" over "941" reads as two things. */
export const unbroken = (words: string) => words.replace(/([A-Z][A-Z0-9]*)-(\d)/g, "$1\u2011$2");

/** Says why an action was refused, in the person's words. */
const why = (cause: unknown) => (cause instanceof ApiError ? cause.message : "The request did not finish.");

/** Runs a change and says how it went: `said` the words, `busy` while it is on its way. */
export function useChange() {
  const [said, setSaid] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const act = (doing: Promise<WaitChanged | unknown>, done: string) => {
    setBusy(true);
    setSaid(null);
    doing.then(
      (answer) => {
        setBusy(false);
        setSaid(isChanged(answer) ? changedWords(done, answer) : done);
      },
      (cause: unknown) => {
        if (cause instanceof SignedOutError) return;
        setBusy(false);
        setSaid(why(cause));
      },
    );
  };
  return { said, busy, act };
}

const isChanged = (answer: unknown): answer is WaitChanged => typeof answer === "object" && answer !== null && (answer as { ok?: unknown }).ok === true;

/**
 * A waiting ticket's menu, under its box: what it starts after (WaitRows), Add a wait, and Start
 * anyway.
 */
function BoxMenu({
  ticket,
  now,
  at,
  lookOf,
  onClose,
}: {
  ticket: QueueTicket;
  now: number;
  at: "start" | "end";
  lookOf(key: string): QueueTicket | null;
  onClose(): void;
}) {
  const [adding, setAdding] = useState(false);
  const { said, busy, act } = useChange();
  const panel = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const away = (event: PointerEvent) => {
      if (event.target instanceof Node && !panel.current?.parentElement?.contains(event.target)) onClose();
    };
    document.addEventListener("pointerdown", away);
    return () => document.removeEventListener("pointerdown", away);
  }, [onClose]);
  return (
    <div
      className="queue-menu"
      data-at={at}
      ref={panel}
      role="group"
      aria-label={`${ticket.key}: what it starts after`}
      onKeyDown={(event) => {
        if (event.key === "Escape") onClose();
      }}
    >
      <p className="queue-menu__title">{ticket.key} starts after</p>
      <WaitRows
        ticketKey={ticket.key}
        waits={ticket.after.map((wait) => {
          const other = lookOf(wait.key);
          return { key: wait.key, title: other?.title ?? "", url: other?.url ?? "", from: wait.from, state: other !== null ? markOf(other.stands).label : null };
        })}
        setAside={ticket.setAside}
        now={now}
        canChange
        busy={busy}
        act={act}
      />
      {adding ? (
        <WaitPicker
          forKey={ticket.key}
          picked={ticket.after.map((wait) => wait.key)}
          label={`Add a wait to ${ticket.key}`}
          note={`${ticket.key} starts once every ticket ticked has merged.`}
          onToggle={(key, on) => act(on ? addWait(ticket.key, key) : removeWait(ticket.key, key), on ? `${ticket.key} starts after ${key} too.` : `${ticket.key} no longer waits for ${key}.`)}
          onClose={() => setAdding(false)}
        />
      ) : (
        <Button variant="ghost" size="compact" icon={<PlusIcon />} disabled={busy} onClick={() => setAdding(true)}>
          Add a wait
        </Button>
      )}
      <div className="queue-menu__start">
        <Button variant="secondary" size="compact" disabled={busy} onClick={() => act(startAnyway(ticket.key), `${ticket.key} is starting.`)}>
          Start anyway
        </Button>
        <span className="caption">Starts it now, without waiting for {ticket.after.length === 1 ? "it" : "them"} to merge.</span>
      </div>
      {said !== null && (
        <p className="caption queue-menu__said" role="status">
          {said}
        </p>
      )}
    </div>
  );
}

export interface WaitRow {
  key: string;
  title: string;
  url: string;
  from?: WaitFrom;
  /** Where the ticket waited for stands, in the app's words, when it is known. */
  state?: string | null;
}

/**
 * What a waiting ticket starts after: each ticket, where the wait was set, and how to take it off.
 * A wait set in Autopilot is removed; a block in Linear is not waited for (Don't wait for it),
 * Linear left as it is; and a block not waited for can be waited for again.
 */
export function WaitRows({
  ticketKey,
  waits,
  setAside = [],
  now,
  canChange,
  busy,
  act,
  page = false,
}: {
  ticketKey: string;
  waits: readonly WaitRow[];
  setAside?: readonly SetAsideWait[];
  now: number;
  canChange: boolean;
  busy: boolean;
  act(doing: Promise<unknown>, done: string): void;
  /** On the ticket's page: roomier rows. */
  page?: boolean;
}) {
  const name = (key: string, title: string) => (
    <span className="queue-waits__name">
      <Link className="queue-box__key" href={pathTo(PATHS.feature, { key })}>
        {key}
      </Link>{" "}
      {title}
    </span>
  );
  return (
    <ul className={page ? "queue-waits queue-waits--page" : "queue-waits"}>
      {waits.map((wait) => {
        // Set in Autopilot, by a person or by Autopilot itself: removed the same way.
        const own = wait.from !== undefined && wait.from.where !== "linear";
        return (
          <li key={wait.key} className="queue-waits__row">
            <span className="queue-waits__words">
              {name(wait.key, wait.title)}
              <span className="caption">
                {wait.state ? `${wait.state} · ` : ""}
                {fromWords(wait.from, now)}
              </span>
              {wait.from !== undefined && <WhyLine from={wait.from} />}
            </span>
            {canChange &&
              (own ? (
                <Button variant="ghost" size="compact" disabled={busy} onClick={() => act(removeWait(ticketKey, wait.key), `${ticketKey} no longer waits for ${wait.key}.`)}>
                  Remove
                </Button>
              ) : (
                <Button
                  variant="ghost"
                  size="compact"
                  disabled={busy}
                  onClick={() => act(setAsideWait(ticketKey, wait.key), `${ticketKey} no longer waits for ${wait.key}. Linear still shows the block.`)}
                >
                  Don't wait for it
                </Button>
              ))}
          </li>
        );
      })}
      {setAside.map((aside) => (
        <li key={aside.key} className="queue-waits__row" data-aside>
          <span className="queue-waits__words">
            {name(aside.key, aside.title)}
            <span className="caption">{asideWords(aside, now)}</span>
          </span>
          {canChange && (
            <Button variant="ghost" size="compact" disabled={busy} onClick={() => act(takeBackWait(ticketKey, aside.key), `${ticketKey} waits for ${aside.key} again.`)}>
              Wait for it again
            </Button>
          )}
        </li>
      ))}
    </ul>
  );
}
