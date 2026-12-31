import { EVERYONE_VIEW, NOT_YOURS_FORMS, NOT_YOUR_DRAFT_WORDS, NOT_YOUR_RUN_WORDS, PEOPLE_PATH, VIEW_PARAM, notYoursWords, personInView, type PeopleList, type PickPerson } from "@autopilot/core/screens";

/** How each form of the refusal of another person's ticket begins and ends (core's notYoursWords). */
const NOT_YOURS_ENDS = NOT_YOURS_FORMS.map((by) => {
  const [start = "", end = ""] = notYoursWords("\u0000", by).split("\u0000");
  return { start, end };
});
import { useCallback, useEffect, useId, useRef, useState } from "react";
import { apiGet } from "../api/client";
import { useSignedIn } from "../api/signed-in";
import type { ViewWord } from "../api/types";
import { ButtonLink } from "../components/Button";
import { EmptyState } from "../components/EmptyState";
import { ChevronDownIcon, InboxIcon } from "../components/icons";
import { Link, routeTo } from "../lib/router";
import { PATHS } from "../routes";
import "./mine.css";

/**
 * Team, steps 2 and 4 (docs/design/README.md, "Whose tickets a screen shows"): every screen shows
 * the signed-in person's own tickets and the unassigned ones. An admin has one dropdown in its
 * place, Me, Everyone, then each person by name: picking a person shows exactly what that person
 * sees. Kept in the address (`?view=everyone`, `?view=<person's id>`), and kept while the admin moves
 * between screens. A member has none. The server cuts the lists: the page only asks for the view.
 */

/** What an admin picked: null for Me, "everyone", or a person's id as text. */
export type Shown = string | null;

/** The last pick, kept while the tab is open: a screen whose address names none shows it. */
let kept: Shown = null;

/** The view as an address names it: Me (null), Everyone, or a person. Anything else is Me. */
const shownOf = (value: string | null): Shown => (value === EVERYONE_VIEW || personInView(value) !== null ? value : null);

/** The view the address asks for; with none, the one the admin picked last in this tab. */
export function shownInAddress(): Shown {
  const asked = new URLSearchParams(window.location.search).get(VIEW_PARAM);
  return asked !== null ? shownOf(asked) : kept;
}

/** Whether the address asks for everyone's tickets. */
export const everyoneInAddress = () => shownInAddress() === EVERYONE_VIEW;

/** Puts the view in the address, keeping the rest, and keeps it for the next screen: Me is the address without it. */
function putInAddress(shown: Shown): void {
  const params = new URLSearchParams(window.location.search);
  if (shown !== null) params.set(VIEW_PARAM, shown);
  else params.delete(VIEW_PARAM);
  const rest = params.toString();
  window.history.replaceState(window.history.state, "", `${window.location.pathname}${rest === "" ? "" : `?${rest}`}${window.location.hash}`);
  kept = shown;
}

/** Whose the page asks for, as its address (or the last pick) says, and how to change it. */
export function useTicketsView(): { shown: Shown; everyone: boolean; set: (shown: Shown) => void } {
  const [shown, setShown] = useState<Shown>(() => {
    const first = shownInAddress();
    // A pick kept from another screen goes in this one's address too, so a reload keeps it; one
    // from the address is kept for the next screen.
    if (first !== null) putInAddress(first);
    return first;
  });
  const set = useCallback((next: Shown) => {
    setShown(next);
    putInAddress(next);
  }, []);
  return { shown, everyone: shown === EVERYONE_VIEW, set };
}

/** An API address asking for what the page shows: everyone's, or one person's. Me adds nothing. */
export function withView(path: string, shown: Shown | boolean): string {
  const value = shown === true ? EVERYONE_VIEW : shown === false ? null : shown;
  if (value === null) return path;
  return `${path}${path.includes("?") ? "&" : "?"}${VIEW_PARAM}=${encodeURIComponent(value)}`;
}

const isPeople = (body: unknown): body is PeopleList =>
  typeof body === "object" && body !== null && Array.isArray((body as PeopleList).people);

/** The team, for an admin's dropdown: read once, kept for the tab. */
let teamKept: Promise<PickPerson[]> | null = null;
export function readTeam(): Promise<PickPerson[]> {
  teamKept ??= apiGet(PEOPLE_PATH, isPeople).then(
    (answer) => answer.people,
    (error: unknown) => {
      teamKept = null;
      throw error;
    },
  );
  return teamKept;
}
/** For tests: forget the team read, and the last pick. */
export const forgetTeam = () => {
  teamKept = null;
  kept = null;
};

/** The words for what is picked: Me, Everyone, or the person's name. */
function pickedWords(shown: Shown, team: readonly PickPerson[]): string {
  if (shown === null) return "Me";
  if (shown === EVERYONE_VIEW) return "Everyone";
  const person = team.find((one) => String(one.id) === shown);
  return person ? (person.name ?? person.login) : "One person";
}

/**
 * An admin's person dropdown: Me, Everyone, then each person in the team by name. Nothing for a
 * member, or before the server has said who may pick. Escape or a click elsewhere closes it.
 */
export function ViewSwitch({ word, shown, onChange }: { word: { canSwitch: boolean } | undefined; shown: Shown; onChange: (shown: Shown) => void }) {
  const me = useSignedIn();
  const [open, setOpen] = useState(false);
  const [team, setTeam] = useState<PickPerson[]>([]);
  const root = useRef<HTMLDivElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const listId = useId();
  const canSwitch = word?.canSwitch === true;
  useEffect(() => {
    if (!canSwitch) return;
    let live = true;
    readTeam().then(
      (people) => live && setTeam(people),
      () => undefined,
    );
    return () => {
      live = false;
    };
  }, [canSwitch]);
  useEffect(() => {
    if (!open) return;
    const onPointerDown = (event: PointerEvent) => {
      if (event.target instanceof Node && !root.current?.contains(event.target)) setOpen(false);
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      setOpen(false);
      trigger.current?.focus();
    };
    document.addEventListener("pointerdown", onPointerDown);
    document.addEventListener("keydown", onKeyDown);
    return () => {
      document.removeEventListener("pointerdown", onPointerDown);
      document.removeEventListener("keydown", onKeyDown);
    };
  }, [open]);
  if (!canSwitch) return null;
  const others = team.filter((one) => one.login.toLowerCase() !== me?.login.toLowerCase());
  const options: { value: Shown; label: string; detail?: string }[] = [
    { value: null, label: "Me" },
    { value: EVERYONE_VIEW, label: "Everyone" },
    ...others.map((one) => ({ value: String(one.id), label: one.name ?? one.login, ...(one.name ? { detail: one.login } : {}) })),
  ];
  const pick = (value: Shown) => {
    setOpen(false);
    trigger.current?.focus();
    if (value !== shown) onChange(value);
  };
  return (
    <div className="view-pick" ref={root} onBlur={(event) => !event.currentTarget.contains(event.relatedTarget) && setOpen(false)}>
      <button
        ref={trigger}
        type="button"
        className="view-pick__trigger"
        aria-haspopup="listbox"
        aria-expanded={open}
        aria-controls={open ? listId : undefined}
        aria-label={`Whose tickets: ${pickedWords(shown, team)}`}
        onClick={() => setOpen(!open)}
      >
        <span className="view-pick__value">{pickedWords(shown, team)}</span>
        <ChevronDownIcon />
      </button>
      {open && (
        <ul id={listId} className="view-pick__list" role="listbox" aria-label="Whose tickets" tabIndex={-1}>
          {options.map((option, index) => (
            <li key={option.value ?? "me"} role="none" className={index === 2 ? "view-pick__first-person" : undefined}>
              <button type="button" role="option" aria-selected={option.value === shown} className="view-pick__option" onClick={() => pick(option.value)}>
                <span>{option.label}</span>
                {option.detail && <span className="caption">{option.detail}</span>}
              </button>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

/** Where an admin links Linear accounts: Settings, Team. A member cannot link one. */
export const teamPath = (): string => `${PATHS.settings}?tab=team`;

/**
 * One line for a person with no Linear account linked: their own tickets cannot be told, only the
 * unassigned ones show. Autopilot links it by itself; only an admin changes it.
 */
export function NoLinkLine({ word }: { word: ViewWord | undefined }) {
  const role = useSignedIn()?.role ?? "member";
  if (!word || word.view !== "mine" || word.linked) return null;
  return (
    <p className="no-link-line" role="note">
      Your Linear account is not linked yet, so only unassigned tickets show.{" "}
      {role === "admin" ? (
        <Link className="text-link" href={teamPath()}>
          Link it in Settings, Team
        </Link>
      ) : (
        "An admin can link it in Settings, Team."
      )}
    </p>
  );
}

/**
 * Whether a page's failure is another person's ticket, or their own run of no ticket, or their
 * draft: the page then says so, and nothing else.
 */
export function isNotYours(error: string | null): error is string {
  if (error === NOT_YOUR_RUN_WORDS || error === NOT_YOUR_DRAFT_WORDS) return true;
  return error !== null && NOT_YOURS_ENDS.some(({ start, end }) => error.startsWith(start) && error.endsWith(end) && error.length > start.length + end.length);
}

/** The plain page a member sees in place of another person's ticket, run or draft. */
export function NotYours({ line }: { line: string }) {
  return (
    <EmptyState
      role="status"
      icon={<InboxIcon />}
      line={line}
      detail="Only they and an admin can open it. Your own tickets and the unassigned ones are on Home."
      action={
        <ButtonLink variant="secondary" {...routeTo(PATHS.home)}>
          Go to Home
        </ButtonLink>
      }
    />
  );
}
