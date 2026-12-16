import { useState } from "react";
import { SignedOutError } from "../../api/client";
import { failureWords } from "../../api/resource";
import type { LinearChoices, LinearLink, TeamPerson } from "../../api/types";
import { Button } from "../../components/Button";
import { PillSelect } from "../../components/PillSelect";
import { linkLinear } from "./team-api";

/**
 * How a link came about, said to whoever reads it: "Matched by email", "Matched by name",
 * "Set by sample-lead" (or "by you"). Autopilot makes the match; only an admin sets one.
 */
export function linkHow(link: LinearLink, own: boolean, me: string): string {
  if (link.how === "admin") return link.by === null ? "Set by an admin" : link.by === me ? "Set by you" : `Set by ${link.by}`;
  if (link.how === "name") return "Matched by name";
  if (link.how === "login") return "Matched by GitHub login";
  if (link.how === "self") return own ? "Picked by you" : "Picked by them";
  if (link.basis === "public-email") return "Matched by public email";
  if (link.basis === "commit-email") return "Matched by commit email";
  return "Matched by email";
}

/** Why a person has no Linear account linked, in a few words, as an admin is told on Team. */
export function unlinkedWhy(person: TeamPerson, me: string): string {
  const why = person.unlinked;
  if (why === undefined) return "Not matched yet";
  if (why.why === "admin") return why.by === me ? "Set to not linked by you" : `Set to not linked by ${why.by ?? "an admin"}`;
  if (why.dropped !== null) {
    return why.dropped.was === "pick" ? `Their own pick, ${why.dropped.account.name}, did not match` : `No longer matches ${why.dropped.account.name}`;
  }
  if (why.why === "two-fit") return "More than one Linear account fits";
  if (why.why === "taken") return "The account that fits is linked to someone else";
  if (why.why === "unread") return "Linear could not be read";
  return person.lastSignedInAt === null ? "No match yet: not signed in" : "No match found";
}

/** Who else a Linear account is linked to: a GitHub login. */
export type TakenBy = ReadonlyMap<string, string>;

/** The picker's choice that gives the person back to Autopilot's matching. Never a Linear id. */
const MATCH = "~match";

/**
 * A person's Linear account. For an admin, Change (Link when there is none) opens a choice of the
 * Linear team's people with Save and Cancel in its place. An account linked to someone else is
 * shown and cannot be picked: one Linear account is one person's. "Not linked" keeps them
 * unlinked; while an admin's choice stands, "Let Autopilot match" gives them back to the matching.
 */
export function LinearAccount({
  person,
  choices,
  me,
  own,
  canChange,
  taken,
}: {
  person: TeamPerson;
  /** The Linear team's people. Null: nothing to pick from (a person's own account). */
  choices: LinearChoices | null;
  /** The signed-in person's login. */
  me: string;
  /** The row is the signed-in person's own. */
  own: boolean;
  canChange: boolean;
  /** Linear account id to the login it is linked to. */
  taken: TakenBy;
}) {
  const current = person.linear?.account.id ?? "";
  const [open, setOpen] = useState(false);
  const [picked, setPicked] = useState(current);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [saved, setSaved] = useState(false);
  const label = own ? "Your Linear account" : `Linear account for ${person.login}`;
  // An admin's choice, an account or Not linked, stands until an admin gives it back.
  const adminsChoice = person.linear?.how === "admin" || person.unlinked?.why === "admin";

  if (open && choices?.people) {
    const options = [
      ...(adminsChoice ? [{ value: MATCH, label: "Let Autopilot match" }] : []),
      { value: "", label: "Not linked" },
      ...choices.people.map((one) => {
        const holder = taken.get(one.id);
        const elsewhere = holder !== undefined && holder !== person.login;
        return {
          value: one.id,
          label: `${one.name}${one.email === null ? "" : ` · ${one.email}`}${elsewhere ? ` · linked to ${holder}` : ""}`,
          disabled: elsewhere,
        };
      }),
    ];
    const unchanged = picked === current;
    const save = async () => {
      setBusy(true);
      setError(null);
      try {
        await linkLinear(person.id, picked === MATCH ? { match: true } : { linear: picked === "" ? null : picked });
        setBusy(false);
        setOpen(false);
        setSaved(true);
      } catch (cause) {
        if (cause instanceof SignedOutError) return;
        setBusy(false);
        setError(failureWords(cause));
      }
    };
    return (
      <div className="linear-account" data-editing>
        <PillSelect label={label} value={picked} options={options} disabled={busy} onChange={setPicked} />
        <div className="linear-account__actions">
          <Button variant="secondary" size="compact" disabled={busy || unchanged} onClick={() => void save()}>
            {busy ? "Saving" : "Save"}
          </Button>
          <Button
            variant="ghost"
            size="compact"
            disabled={busy}
            onClick={() => {
              setOpen(false);
              setError(null);
              setPicked(current);
            }}
          >
            Cancel
          </Button>
        </div>
        {error !== null && (
          <p className="linear-account__error" role="alert">
            {error}
          </p>
        )}
      </div>
    );
  }

  const link = person.linear;
  return (
    <div className="linear-account">
      <div className="linear-account__words">
        {link === null ? (
          <>
            <span className="linear-account__none">Not linked</span>
            {!own || person.unlinked !== undefined ? <span className="caption">{unlinkedWhy(person, me)}</span> : null}
          </>
        ) : (
          <>
            <span className="linear-account__name">{link.account.name}</span>
            <span className="caption">
              {link.account.email === null ? "" : `${link.account.email} · `}
              {linkHow(link, own, me)}
            </span>
          </>
        )}
        {saved && (
          <span className="caption" role="status">
            Saved.
          </span>
        )}
      </div>
      {canChange && choices?.people && (
        <Button
          variant="tertiary"
          size="compact"
          aria-label={own ? "Change your Linear account" : `Change ${person.login}'s Linear account`}
          onClick={() => {
            setPicked(current);
            setSaved(false);
            setOpen(true);
          }}
        >
          {link === null ? "Link" : "Change"}
        </Button>
      )}
    </div>
  );
}

/** Which Linear account is whose, from the people Autopilot knows. */
export function takenBy(people: readonly TeamPerson[]): TakenBy {
  return new Map(people.flatMap((one) => (one.linear === null ? [] : [[one.linear.account.id, one.login] as const])));
}
