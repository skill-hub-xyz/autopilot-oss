import { useEffect, useId, useRef, useState } from "react";
import type { KeyboardEvent } from "react";
import { failureWords } from "../../api/resource";
import { SEARCH_MAX, SEARCH_MIN } from "@autopilot/core/screens";
import type { SearchHit } from "../../api/types";
import { RepoChip } from "../../components/Chip";
import { SearchIcon } from "../../components/icons";
import { isSafeHref } from "../../lib/links";
import type { Params } from "../../lib/router";
import { Link } from "../../lib/router";
import { search } from "./api";

/** How long typing pauses before the search is made. */
export const SEARCH_WAIT_MS = 300;
/** What looks like a sha is looked up on GitHub too: only after a longer pause, or on Enter. */
export const SHA_WAIT_MS = 800;

const looksLikeSha = (words: string) => /^[0-9a-f]{7,40}$/i.test(words);

const KIND: Record<SearchHit["kind"], string> = { ticket: "Ticket", pull: "Pull request", commit: "Commit" };

type Found =
  | { step: "idle" }
  | { step: "looking"; words: string }
  | { step: "found"; words: string; hits: SearchHit[] }
  | { step: "failed"; words: string; why: string };

function Hit({ hit, onPick }: { hit: SearchHit; onPick: () => void }) {
  const inner = (
    <>
      <span className="search__label">{hit.label}</span>
      <span className="search__title">{hit.title}</span>
      <span className="search__kind caption">{KIND[hit.kind] ?? hit.kind}</span>
      {hit.repo !== null && <RepoChip repo={hit.repo} />}
    </>
  );
  if (hit.path !== null && hit.path.startsWith("/")) {
    return (
      <Link className="search__hit" href={hit.path} onClick={onPick}>
        {inner}
      </Link>
    );
  }
  if (!isSafeHref(hit.url)) return <span className="search__hit">{inner}</span>;
  return (
    <a className="search__hit" href={hit.url} target="_blank" rel="noopener noreferrer" onClick={onPick}>
      {inner}
      <span className="visually-hidden"> (opens in a new tab)</span>
    </a>
  );
}

/**
 * Home's search, at the start of the top bar: tickets, pull requests and commits, by key,
 * number, sha or words of a title. It looks once typing stops, and only for two characters
 * or more; for what looks like a sha, once typing has stopped a little longer, or on Enter.
 * A ticket of Autopilot's opens its feature; anything else opens where it lives.
 */
export function HomeSearch(_props: { params: Params }) {
  const [words, setWords] = useState("");
  const [found, setFound] = useState<Found>({ step: "idle" });
  const [open, setOpen] = useState(false);
  const box = useRef<HTMLDivElement>(null);
  // Set while Escape puts the focus back in the field: that focus does not open the list.
  const quiet = useRef(false);
  const listId = useId();
  const statusId = useId();
  // Enter asks at once: the words it was pressed for, and how many times it was.
  const entered = useRef<string | null>(null);
  const [presses, setPresses] = useState(0);

  const wanted = words.replace(/\s+/g, " ").trim();
  useEffect(() => {
    if (wanted.length < SEARCH_MIN || wanted.length > SEARCH_MAX) {
      setFound({ step: "idle" });
      return;
    }
    const stop = new AbortController();
    const wait = entered.current === wanted ? 0 : looksLikeSha(wanted) ? SHA_WAIT_MS : SEARCH_WAIT_MS;
    const timer = window.setTimeout(() => {
      setFound({ step: "looking", words: wanted });
      search(wanted, stop.signal).then(
        (results) => setFound({ step: "found", words: wanted, hits: results.hits }),
        (cause: unknown) => {
          if (!stop.signal.aborted) setFound({ step: "failed", words: wanted, why: failureWords(cause) });
        },
      );
    }, wait);
    return () => {
      window.clearTimeout(timer);
      stop.abort();
    };
  }, [wanted, presses]);

  // A click anywhere else closes the list.
  useEffect(() => {
    if (!open) return;
    const away = (event: MouseEvent) => {
      if (box.current && event.target instanceof Node && !box.current.contains(event.target)) setOpen(false);
    };
    document.addEventListener("mousedown", away);
    return () => document.removeEventListener("mousedown", away);
  }, [open]);

  const onKey = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.key === "Escape" && open) {
      quiet.current = true;
      box.current?.querySelector("input")?.focus();
      quiet.current = false;
      setOpen(false);
      return;
    }
    if (event.key !== "ArrowDown" && event.key !== "ArrowUp") return;
    const hits = [...(box.current?.querySelectorAll<HTMLElement>(".search__hit") ?? [])];
    if (hits.length === 0) return;
    event.preventDefault();
    const at = hits.indexOf(document.activeElement as HTMLElement);
    const next = event.key === "ArrowDown" ? (at + 1) % hits.length : at <= 0 ? hits.length - 1 : at - 1;
    hits[next]?.focus();
  };

  const shown = open && found.step !== "idle";
  const said =
    found.step === "looking"
      ? "Searching"
      : found.step === "failed"
        ? `The search failed. ${found.why}`
        : found.step === "found"
          ? found.hits.length === 0
            ? `Nothing found for “${found.words}”`
            : `${found.hits.length} found`
          : "";

  return (
    <div className="search" ref={box} onKeyDown={onKey}>
      <form
        className="search__form"
        role="search"
        onSubmit={(event) => {
          event.preventDefault();
          entered.current = wanted;
          setPresses((count) => count + 1);
        }}
      >
        <label className="search__field">
          <SearchIcon />
          <span className="visually-hidden">Search</span>
          <input
            type="search"
            className="search__input"
            placeholder="Search tickets, PRs, shas"
            value={words}
            maxLength={SEARCH_MAX}
            autoComplete="off"
            aria-controls={listId}
            aria-expanded={shown}
            aria-describedby={statusId}
            onChange={(event) => {
              setWords(event.target.value);
              setOpen(true);
            }}
            onFocus={() => {
              if (!quiet.current) setOpen(true);
            }}
          />
        </label>
      </form>
      <p id={statusId} className="visually-hidden" role="status">
        {shown ? said : ""}
      </p>
      <div id={listId} className="search__results" hidden={!shown}>
        {found.step === "found" && found.hits.length > 0 ? (
          <ul role="list" className="search__list">
            {found.hits.map((hit) => (
              <li key={`${hit.kind}:${hit.repo ?? ""}:${hit.label}:${hit.url}`}>
                <Hit hit={hit} onPick={() => setOpen(false)} />
              </li>
            ))}
          </ul>
        ) : (
          <p className="search__said caption">{said}</p>
        )}
      </div>
    </div>
  );
}
