import { useEffect, useId, useRef, useState } from "react";
import { useResource } from "../../api/resource";
import { Button } from "../../components/Button";
import { RepoChip } from "../../components/Chip";
import { SearchIcon } from "../../components/icons";
import { candidatesKey, getCandidates } from "./api";
import "./queue.css";

/** What a search matches: the key, or words of the title. */
const fits = (words: string, key: string, title: string) => {
  const asked = words.trim().toLowerCase();
  return asked === "" || key.toLowerCase().includes(asked) || title.toLowerCase().includes(asked);
};

/**
 * The tickets a ticket starts after, picked from the team's tickets that Autopilot lists, by key
 * or title: the Send sheet's Start after, and Add a wait on the Queue and on a waiting ticket's
 * page. A tick picks one, another untick takes it back. A ticket that cannot be picked here (itself,
 * one that would close a circle) is listed greyed, with why.
 */
export function WaitPicker({
  forKey,
  picked,
  onToggle,
  onClose,
  label,
  note,
}: {
  /** The ticket the waits are for. */
  forKey: string | null;
  picked: readonly string[];
  onToggle(key: string, on: boolean): void;
  onClose(): void;
  /** Names the panel for screen readers. */
  label: string;
  /** One line under the list: what the picks do. */
  note: string;
}) {
  const [words, setWords] = useState("");
  const candidates = useResource(candidatesKey(forKey), (signal) => getCandidates(forKey, signal), { refreshMs: 60_000 });
  const search = useRef<HTMLInputElement>(null);
  const listId = useId();
  useEffect(() => {
    search.current?.focus();
  }, []);
  // The tickets ticked when the list opened come first; the order then stays put while ticking.
  const [first] = useState(() => new Set(picked));
  const shown = (candidates.data?.tickets ?? [])
    .filter((ticket) => fits(words, ticket.key, ticket.title))
    .sort((a, b) => Number(first.has(b.key)) - Number(first.has(a.key)));
  return (
    <div
      className="wait-picker"
      role="dialog"
      aria-label={label}
      onKeyDown={(event) => {
        if (event.key === "Escape") onClose();
      }}
    >
      <label className="wait-picker__search">
        <SearchIcon />
        <span className="visually-hidden">Find a ticket by key or title</span>
        <input
          ref={search}
          type="search"
          placeholder="Find a ticket by key or title"
          value={words}
          aria-controls={listId}
          onChange={(event) => setWords(event.target.value)}
        />
      </label>
      <ul className="wait-picker__list" id={listId} aria-busy={candidates.loading && candidates.data === null}>
        {candidates.data === null && candidates.error === null && (
          <li className="wait-picker__empty">
            <span className="skeleton" />
          </li>
        )}
        {candidates.error !== null && candidates.data === null && <li className="wait-picker__empty caption">{candidates.error}</li>}
        {candidates.data !== null && shown.length === 0 && <li className="wait-picker__empty caption">No ticket fits “{words}”.</li>}
        {shown.map((ticket) => {
          const on = picked.includes(ticket.key);
          return (
            <li key={ticket.key}>
              <label className="wait-picker__row" data-refused={ticket.refused !== undefined || undefined} data-on={on || undefined}>
                <input
                  type="checkbox"
                  checked={on}
                  disabled={ticket.refused !== undefined}
                  onChange={(event) => onToggle(ticket.key, event.target.checked)}
                />
                <span className="wait-picker__words">
                  <span className="wait-picker__head">
                    <span className="wait-picker__key">{ticket.key}</span>
                    <span className="caption">{ticket.state}</span>
                  </span>
                  <span className="wait-picker__title" title={ticket.title}>
                    {ticket.title}
                  </span>
                  {ticket.refused !== undefined && <span className="caption">{ticket.refused}</span>}
                </span>
                {ticket.repo !== null && <RepoChip repo={ticket.repo} />}
              </label>
            </li>
          );
        })}
      </ul>
      <div className="wait-picker__foot">
        <p className="caption">{note}</p>
        <Button variant="secondary" size="compact" onClick={onClose}>
          Done
        </Button>
      </div>
    </div>
  );
}
