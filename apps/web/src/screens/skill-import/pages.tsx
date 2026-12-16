import { LISTING_SAID, NEWER_SAID, type SkillListing } from "@autopilot/core/screens";
import { useId, useState, type FormEvent } from "react";
import { SignedOutError } from "../../api/client";
import { failureWords, useResource } from "../../api/resource";
import { Button } from "../../components/Button";
import { ExternalLink } from "../../components/ExternalLink";
import { PageHeader } from "../../components/PageHeader";
import { formatAgo } from "../../lib/format";
import { useNow } from "../../lib/hooks";
import { Link, navigate, type Params } from "../../lib/router";
import { useRepoName } from "../../lib/repos";
import { ListingCard } from "./Listing";
import { NewerMark } from "./Imported";
import { ReadingCard } from "./Reading";
import { addImported, getImportedSkill, getLook, importedPath, lookAt, lookPath, removeImported } from "./api";
import { AuthorOnly, BackToSkills, Facts, Files, SKILLS_TAB, Steps, dayOf, shortCommit } from "./parts";

export const ADD_PATH = "/settings/skills/add";
export const readPathOf = (look: string) => `${ADD_PATH}/${encodeURIComponent(look)}`;
export const keptPathOf = (name: string) => `/settings/skills/imported/${encodeURIComponent(name)}`;

/** The shelves, as links that open in a new tab and send no referrer. Autopilot searches none of them itself. */
const PLACES = [
  { name: "github.com/anthropics/skills", href: "https://github.com/anthropics/skills", note: "Anthropic's examples and document skills." },
  {
    name: "Claude Code plugin marketplaces",
    href: "https://github.com/anthropics/claude-plugins-official",
    note: "Plugins curated by Anthropic, and a community list. A plugin may hold skills.",
  },
  { name: "skills.sh", href: "https://skills.sh", note: "An open directory of skills, ranked by installs." },
] as const;

function PlacesToLook() {
  const ids = useId();
  return (
    <div className="skill-import__places" aria-labelledby={`${ids}-title`} role="group">
      <h3 className="skill-import__sub" id={`${ids}-title`}>
        Places to look
      </h3>
      <ul>
        {PLACES.map((place) => (
          <li key={place.name}>
            <ExternalLink href={place.href}>{place.name}</ExternalLink>
            <span className="caption">{place.note}</span>
          </li>
        ))}
        <li>
          <span>Any public GitHub repository</span>
          <span className="caption">Your team's own included.</span>
        </li>
      </ul>
      <p className="caption">Anyone can publish a skill, and none of these can vouch for every one. Autopilot shows you all of it before it is added.</p>
    </div>
  );
}

/** Where Look's answer leads: a skill's reading (saying when a skills.sh address led there), or the listing. */
const readingPath = (answer: { look: string; shelf?: boolean }) => `${readPathOf(answer.look)}${answer.shelf ? "?via=skills.sh" : ""}`;

/**
 * Add a skill, step 1: an address. A skill's folder opens step 2; a folder of several skills
 * lists them here, and Read it opens step 2 for one, at the listing's commit.
 */
export function AddSkillPage(_props: { params: Params }) {
  const ids = useId();
  const [typed, setTyped] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [listing, setListing] = useState<{ address: string; data: SkillListing } | null>(null);
  const [reading, setReading] = useState<string | null>(null);
  const [readError, setReadError] = useState<string | null>(null);

  async function look(event: FormEvent) {
    event.preventDefault();
    const address = typed.trim();
    if (address === "" || busy) return;
    setBusy(true);
    setError(null);
    setListing(null);
    setReadError(null);
    try {
      const answer = await lookAt(address);
      if ("look" in answer) {
        navigate(readingPath(answer));
        return;
      }
      setListing({ address, data: answer.listing });
    } catch (cause) {
      if (cause instanceof SignedOutError) return;
      setError(failureWords(cause));
    }
    setBusy(false);
  }

  async function read(path: string) {
    if (listing === null || reading !== null) return;
    setReading(path);
    setReadError(null);
    try {
      const answer = await lookAt(listing.address, { path, commit: listing.data.commit });
      if ("look" in answer) {
        navigate(readingPath(answer));
        return;
      }
    } catch (cause) {
      if (cause instanceof SignedOutError) return;
      setReadError(failureWords(cause));
    }
    setReading(null);
  }

  return (
    <>
      <PageHeader title="Add a skill" />
      <div className="skill-import">
        <BackToSkills />
        <Steps at={1} />
        <form className="skills-card" onSubmit={look} aria-labelledby={`${ids}-title`} noValidate>
          <h2 className="runs-form__title" id={`${ids}-title`}>
            Where it is
          </h2>
          <div className="field">
            <label className="field__label" htmlFor={`${ids}-address`}>
              Its address on GitHub
            </label>
            <span className="skill-import__look">
              <input
                id={`${ids}-address`}
                aria-describedby={`${ids}-hint`}
                aria-invalid={error !== null || undefined}
                className="field__input"
                type="url"
                spellCheck={false}
                autoComplete="off"
                placeholder="github.com/owner/repository"
                value={typed}
                onChange={(event) => {
                  setTyped(event.target.value);
                  setError(null);
                }}
              />
              <Button variant="primary" type="submit" disabled={typed.trim() === "" || busy}>
                {busy ? "Looking" : "Look"}
              </Button>
            </span>
            <span className="field__hint" id={`${ids}-hint`}>
              A skill's folder, a public repository that holds skills, or a skill's page on skills.sh.
            </span>
            {error !== null && (
              <p className="runs-form__error" role="alert">
                {error}
              </p>
            )}
          </div>
          <PlacesToLook />
        </form>
        {listing !== null && <ListingCard listing={listing.data} busy={reading} error={readError} onRead={read} />}
      </div>
    </>
  );
}

/** Add a skill, step 2: everything it would bring, read from Autopilot's own copy, and the person's decision. */
export function ReadSkillPage({ params }: { params: Params }) {
  const hash = params.look ?? "";
  // Only a mark that a skills.sh address led here: the repository it names is the reading's own.
  const viaShelf = new URLSearchParams(window.location.search).get("via") === "skills.sh";
  const reading = useResource(lookPath(hash), (signal) => getLook(hash, signal));
  const [busy, setBusy] = useState(false);
  const [added, setAdded] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const data = reading.data;

  async function add() {
    if (data === null || data.look === null || busy) return;
    setBusy(true);
    setError(null);
    try {
      const answer = await addImported(data.look, data.copy);
      setAdded(answer.name);
    } catch (cause) {
      if (cause instanceof SignedOutError) return;
      setError(failureWords(cause));
    }
    setBusy(false);
  }

  return (
    <>
      <PageHeader title="Add a skill" />
      <div className="skill-import">
        <Link className="skill-import__back text-link" href={ADD_PATH}>
          <span aria-hidden="true">← </span>Find it
        </Link>
        <Steps at={2} />
        {reading.error !== null && data === null && (
          <p className="runs-form__error" role="alert">
            {reading.error}
          </p>
        )}
        {data === null && reading.error === null && (
          <div className="skills-card" aria-busy="true" aria-label="Reading the skill">
            <span className="skeleton" aria-hidden="true" />
            <span className="skeleton" aria-hidden="true" />
          </div>
        )}
        {data !== null && (
          <div className="skill-import__layout">
            <div className="skill-import__side">
              <section className="skills-card" aria-label={data.name}>
                <h2 className="skill-import__name">
                  <code>{data.name}</code>
                </h2>
                <p>{data.description}</p>
                {viaShelf && <p className="caption">{LISTING_SAID.shelfRead(data.source.owner, data.source.repo)}</p>}
                <Facts skill={data} />
              </section>
              <ReadingCard view={data.reading} copy={data.copy} />
              <section className="skills-card" aria-label="Your decision">
                <AuthorOnly />
                {added !== null ? (
                  <p className="runs-form__done" role="status">
                    Added to the library at {shortCommit(data.commit)}. It is off in every repository until you switch it on in{" "}
                    <Link className="text-link" href={SKILLS_TAB}>
                      Settings, Skills
                    </Link>
                    .
                  </p>
                ) : data.cannotAdd ? (
                  <p className="skill-import__warn" role="status">
                    {data.cannotAdd}
                  </p>
                ) : data.reading?.state !== "kept" ? (
                  <p className="caption" role="status">
                    {data.reading?.state === "reading" ? "Add waits for Codex's reading." : "There is no adding a skill before Codex has read it."}
                  </p>
                ) : (
                  <div className="runs-form__actions skill-import__actions">
                    <Button variant="primary" disabled={busy} onClick={add}>
                      {busy ? "Adding" : "Add to the library"}
                    </Button>
                    <span className="caption">Added, it is off in every repository until you switch it on.</span>
                  </div>
                )}
                {error !== null && (
                  <p className="runs-form__error" role="alert">
                    {error}
                  </p>
                )}
              </section>
            </div>
            <div className="skill-import__main">
              <Files files={data.files} />
            </div>
          </div>
        )}
      </div>
    </>
  );
}

/** An imported skill's own page: the kept copy read again, where it is on, and Remove. */
export function KeptSkillPage({ params }: { params: Params }) {
  const repoName = useRepoName();
  const name = params.name ?? "";
  const now = useNow();
  const skill = useResource(importedPath(name), (signal) => getImportedSkill(name, signal));
  const [confirming, setConfirming] = useState(false);
  const [busy, setBusy] = useState(false);
  const [removed, setRemoved] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const data = skill.data;

  async function remove() {
    if (busy) return;
    setBusy(true);
    setError(null);
    try {
      await removeImported(name);
      setRemoved(true);
    } catch (cause) {
      if (cause instanceof SignedOutError) return;
      setError(failureWords(cause));
    }
    setBusy(false);
    setConfirming(false);
  }

  if (removed) {
    return (
      <>
        <PageHeader title={name} />
        <div className="skill-import">
          <BackToSkills />
          <section className="skills-card">
            <p className="runs-form__done" role="status">
              Removed from the library. It is off in every repository from now. A run already started keeps it until it ends.
            </p>
          </section>
        </div>
      </>
    );
  }

  return (
    <>
      <PageHeader title={name} />
      <div className="skill-import">
        <BackToSkills />
        {skill.error !== null && data === null && (
          <p className="runs-form__error" role="alert">
            {skill.error}
          </p>
        )}
        {data === null && skill.error === null && (
          <div className="skills-card" aria-busy="true" aria-label="Reading the skill">
            <span className="skeleton" aria-hidden="true" />
            <span className="skeleton" aria-hidden="true" />
          </div>
        )}
        {data !== null && (
          <div className="skill-import__layout">
            <div className="skill-import__side">
              <section className="skills-card" aria-label={data.name}>
                <p>{data.description}</p>
                <Facts
                  skill={data}
                  extra={
                    data.kept && (
                      <>
                        <dt>Added</dt>
                        <dd>
                          By {data.kept.addedBy} {formatAgo(data.kept.addedAt, now)}
                        </dd>
                        {data.kept.moved && (
                          <>
                            <dt>Moved</dt>
                            <dd>
                              From <code>{shortCommit(data.kept.moved.from)}</code> by {data.kept.moved.by} {formatAgo(data.kept.moved.at, now)}
                            </dd>
                          </>
                        )}
                        <dt>Switched on</dt>
                        <dd>{data.kept.on.length === 0 ? "Nowhere yet" : `In ${data.kept.on.map((repo) => repoName(repo) ?? repo).join(", ")}`}</dd>
                      </>
                    )
                  }
                />
                {data.newer && <NewerMark name={data.name} />}
                {data.watch === "fixed" && <p className="caption">{NEWER_SAID.fixed}</p>}
                {data.watch && data.watch !== "fixed" && (
                  <p className="skill-import__warn">Its source could not be read on {dayOf(data.watch.goneOn)}. Autopilot's copy is unchanged.</p>
                )}
              </section>
              <ReadingCard view={data.reading} copy={data.copy} added />
              <section className="skills-card" aria-label="Remove">
                <AuthorOnly />
                {confirming ? (
                  <div className="skill-import__confirm" role="group" aria-label={`Remove ${data.name}`}>
                    <p>Remove {data.name} from the library? It goes off in every repository at once.</p>
                    <div className="runs-form__actions skill-import__actions">
                      <Button variant="destructive" size="compact" disabled={busy} onClick={remove}>
                        {busy ? "Removing" : "Remove"}
                      </Button>
                      <Button variant="tertiary" size="compact" disabled={busy} onClick={() => setConfirming(false)}>
                        Keep it
                      </Button>
                    </div>
                  </div>
                ) : (
                  <div className="runs-form__actions skill-import__actions">
                    <Button variant="tertiary" onClick={() => setConfirming(true)}>
                      Remove from the library
                    </Button>
                    <span className="caption">Takes it off every repository at once. Runs under way keep it until they end.</span>
                  </div>
                )}
                {error !== null && (
                  <p className="runs-form__error" role="alert">
                    {error}
                  </p>
                )}
              </section>
            </div>
            <div className="skill-import__main">
              <Files files={data.files} />
            </div>
          </div>
        )}
      </div>
    </>
  );
}
