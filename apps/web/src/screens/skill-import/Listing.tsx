import { LISTING_LIMIT, LISTING_SAID, type ListedSkill, type SkillListing } from "@autopilot/core/screens";
import { useId } from "react";
import { Button } from "../../components/Button";
import { Chip } from "../../components/Chip";
import { dayOf, shortCommit } from "./parts";

/**
 * A folder of several skills, as Look answered it (docs/design/README.md, "Settings → Skills",
 * Add a skill). Every name, line and folder is the outside world's: shown as text, never a link.
 * Read it looks at that folder at the listing's own commit.
 */

const filesText = (skill: ListedSkill) =>
  `${skill.files === 1 ? "1 file" : `${skill.files} files`}${skill.programs === 1 ? ", one a program the agent may run" : skill.programs > 1 ? `, ${skill.programs} of them programs the agent may run` : ""}`;

function Row({ skill, busy, onRead }: { skill: ListedSkill; busy: string | null; onRead: (path: string) => void }) {
  const greyed = skill.why !== null;
  const canRead = !greyed && !skill.noName;
  return (
    <li data-greyed={greyed || undefined}>
      <span className="skill-import__found-words">
        {skill.name !== null ? <code className="skills-library__name">{skill.name}</code> : <code className="skills-library__name">{skill.path.split("/").pop()}</code>}
        {skill.description !== null && <span>{skill.description}</span>}
        <span className="caption">
          <code>{skill.path}</code>
          {!greyed && ` · ${filesText(skill)}`}
        </span>
        {greyed && <span className="caption">{skill.why}</span>}
        {skill.noName && <span className="skill-import__warn">{LISTING_SAID.noName}</span>}
        {skill.warnings.map((warning) => (
          <span key={warning} className="skill-import__warn">
            {warning}
          </span>
        ))}
      </span>
      <span className="skill-import__found-end">
        {skill.inLibrary !== null && <Chip>In the library at {shortCommit(skill.inLibrary.commit)}</Chip>}
        {canRead && (
          <Button variant="secondary" size="compact" disabled={busy !== null} onClick={() => onRead(skill.path)} aria-label={`Read ${skill.name ?? skill.path}`}>
            {busy === skill.path ? "Reading" : "Read it"}
          </Button>
        )}
      </span>
    </li>
  );
}

export function ListingCard({ listing, busy, error, onRead }: { listing: SkillListing; busy: string | null; error: string | null; onRead: (path: string) => void }) {
  const ids = useId();
  const where = `${listing.owner}/${listing.repo}${listing.path === "" ? "" : `/${listing.path}`}`;
  const count = listing.skills.length;
  return (
    <section className="skills-card" aria-labelledby={`${ids}-title`}>
      <h2 className="runs-form__title" id={`${ids}-title`}>
        {count === 1 ? "1 skill" : `${count} skills`} in {where}
      </h2>
      {listing.shelf && <p className="caption">{LISTING_SAID.shelfRead(listing.owner, listing.repo)}</p>}
      {listing.lookedFor !== null && <p className="skill-import__warn">{LISTING_SAID.lookedFor(listing.lookedFor.name, listing.lookedFor.count)}</p>}
      <p className="caption">
        At {shortCommit(listing.commit)}, {dayOf(listing.committedAt)}
        {listing.ref === null ? ", its newest commit" : ""}. Pick one to read it before it is added.
      </p>
      {listing.found > LISTING_LIMIT && <p className="skill-import__warn">{LISTING_SAID.more(listing.found)}</p>}
      {listing.withoutSignIn && <p className="caption">{LISTING_SAID.withoutSignIn}</p>}
      <ul className="skill-import__found">
        {listing.skills.map((skill) => (
          <Row key={skill.path} skill={skill} busy={busy} onRead={onRead} />
        ))}
      </ul>
      {listing.plugin && <p className="caption">{LISTING_SAID.plugin}</p>}
      {error !== null && (
        <p className="runs-form__error" role="alert">
          {error}
        </p>
      )}
    </section>
  );
}
