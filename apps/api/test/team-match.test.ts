import { describe, expect, it } from "vitest";
import { emailHash, type LinearPerson } from "@autopilot/core";
import { applyMatches } from "../src/web/team/link";
import { localPartOf, matchPeople, normalName, type EmailKind, type GitHubSide, type LinearSide } from "../src/web/team/match";
import type { PeopleDoc } from "../src/web/team/people";
import { RUN_KEY } from "./world";

/**
 * How Autopilot tells who is who in Linear (match.ts): every rule, how sure each is, and that two
 * candidates on either side match nobody. Every person and email here is made up.
 */

const hash = (email: string) => emailHash(email, RUN_KEY);

const person = (id: number, login: string, name: string | null, emails: [string, EmailKind][] = []): GitHubSide => ({
  id,
  login,
  name,
  emails: emails.map(([email, kind]) => ({ hash: hash(email), kind })),
});

const account = (id: string, name: string, email: string | null, displayName: string | null = null): LinearSide => ({
  id,
  name,
  displayName,
  emailHash: email === null ? null : hash(email),
  localPart: localPartOf(email),
});

const match = (github: GitHubSide[], linear: LinearSide[]) => Object.fromEntries(matchPeople(github, linear));

describe("matching a person to their Linear account", () => {
  const LINEAR = [account("lin-sam", "Sam Lee", "sam@example.com"), account("lin-ana", "Ana Ruiz", "ana.ruiz@example.com"), account("lin-kim", "Kim Park", null, "kimp")];

  it("is sure on a verified email, and likely on a public or commit email", () => {
    expect(match([person(1, "sam-gh", null, [["SAM@example.com ", "verified"]])], LINEAR)).toEqual({
      1: { account: "lin-sam", confidence: "sure", basis: "verified-email" },
    });
    expect(match([person(1, "sam-gh", null, [["sam@example.com", "public"]])], LINEAR)[1]).toEqual({ account: "lin-sam", confidence: "likely", basis: "public-email" });
    expect(match([person(1, "sam-gh", null, [["sam@example.com", "commit"]])], LINEAR)[1]).toEqual({ account: "lin-sam", confidence: "likely", basis: "commit-email" });
  });

  it("is likely on the same full name, whatever the case, accents, spacing or order of first and last", () => {
    for (const name of ["Ana Ruiz", "ana  ruiz", "Ruiz, Ana", "Ána Ruíz", " RUIZ ana "]) {
      expect([name, match([person(2, "a-r", name)], LINEAR)[2]]).toEqual([name, { account: "lin-ana", confidence: "likely", basis: "name" }]);
    }
    // A display name counts as a name too, and one word is not a full name.
    expect(match([person(3, "kp", "Park Kim")], LINEAR)[3]).toMatchObject({ account: "lin-kim", basis: "name" });
    expect(match([person(4, "x", "Kimp")], [account("lin-kimp", "Kimp", null)])[4]).toEqual({ none: "no-match" });
    expect(normalName("Zoë  O'Brien-Smith")).toBe("brien o smith zoe");
    expect(normalName("Prince")).toBeNull();
  });

  it("is likely when the Linear email, before the @, is the GitHub login", () => {
    expect(match([person(5, "Sam", null)], LINEAR)[5]).toEqual({ account: "lin-sam", confidence: "likely", basis: "login" });
    expect(match([person(5, "ana.ruiz", null)], LINEAR)[5]).toMatchObject({ account: "lin-ana", basis: "login" });
    expect(localPartOf("Dev+linear@example.com")).toBe("dev");
    expect(localPartOf("not-an-email")).toBeNull();
  });

  it("keeps the strongest rule a pair fits by", () => {
    const sam = person(1, "sam", "Sam Lee", [["sam@example.com", "public"], ["sam@example.com", "verified"]]);
    expect(match([sam], LINEAR)[1]).toEqual({ account: "lin-sam", confidence: "sure", basis: "verified-email" });
  });

  it("matches nobody when two Linear accounts fit one person, by one rule or by two", () => {
    const twins = [account("lin-1", "Sam Lee", "sam@one.example"), account("lin-2", "Sam Lee", "sam@two.example")];
    expect(match([person(1, "sl", "Sam Lee")], twins)[1]).toEqual({ none: "two-fit" });
    // The same email on two Linear accounts is no sure match either.
    expect(match([person(1, "sl", null, [["dup@example.com", "verified"]])], [account("a", "A One", "dup@example.com"), account("b", "B Two", "dup@example.com")])[1]).toEqual({
      none: "two-fit",
    });
    // Their verified email is one account's, their name another's: two candidates.
    expect(match([person(1, "x", "Ana Ruiz", [["sam@example.com", "verified"]])], LINEAR)[1]).toEqual({ none: "two-fit" });
    // The same login before the @ in two Linear workspaces' emails.
    expect(match([person(1, "dev", null)], [account("a", "A One", "dev@one.example"), account("b", "B Two", "dev@two.example")])[1]).toEqual({ none: "two-fit" });
  });

  it("matches nobody when one Linear account fits two people", () => {
    const both = match([person(1, "a", "Sam Lee"), person(2, "b", "Lee Sam")], LINEAR);
    expect(both).toEqual({ 1: { none: "two-fit" }, 2: { none: "two-fit" } });
    // A verified email of one, and the public email of another: the account fits both.
    const shared = match([person(1, "a", null, [["sam@example.com", "verified"]]), person(2, "b", null, [["sam@example.com", "public"]])], LINEAR);
    expect(shared).toEqual({ 1: { none: "two-fit" }, 2: { none: "two-fit" } });
  });

  it("says no-match for a person nothing fits, and matches each of several people on their own", () => {
    const outcomes = match([person(1, "sam", null), person(2, "ar", "Ana Ruiz"), person(3, "nobody", "No One")], LINEAR);
    expect(outcomes).toEqual({
      1: { account: "lin-sam", confidence: "likely", basis: "login" },
      2: { account: "lin-ana", confidence: "likely", basis: "name" },
      3: { none: "no-match" },
    });
  });
});

describe("applying the matching to the people kept", () => {
  const AT = "2026-12-14T12:00:00.000Z";
  const BEFORE = "2026-12-01T12:00:00.000Z";
  const lin = (id: string, name: string): LinearPerson => ({ id, name, email: null, avatarUrl: null });
  const LINEAR = [lin("lin-a", "A Person"), lin("lin-b", "B Person")];
  const kept = (login: string, linear: PeopleDoc["people"][string]["linear"], more: Partial<PeopleDoc["people"][string]> = {}) => ({
    login,
    name: null,
    avatarUrl: null,
    linear,
    lastSignedInAt: BEFORE,
    github: { emails: [], read: true, at: BEFORE },
    ...more,
  });
  const apply = (doc: PeopleDoc, outcomes: [number, ReturnType<typeof matchPeople> extends Map<number, infer O> ? O : never][]) =>
    applyMatches({ doc, ids: [1, 2], outcomes: new Map(outcomes), linear: LINEAR, at: AT, logins: new Map([[1, "one"], [2, "two"]]) });

  it("gives back the very document when nothing changes", () => {
    const doc: PeopleDoc = { v: 1, people: { 1: kept("one", { account: lin("lin-a", "A Person"), how: "name", by: null, at: BEFORE, confidence: "likely", basis: "name" }) } };
    const next = apply(doc, [[1, { account: "lin-a", confidence: "likely", basis: "name" }], [2, { none: "no-match" }]]);
    expect(next.doc).toBe(doc);
    expect(next.notes).toEqual([]);
  });

  it("moves a match to the account that fits now, without two people ever holding one", () => {
    const doc: PeopleDoc = {
      v: 1,
      people: {
        1: kept("one", { account: lin("lin-a", "A Person"), how: "name", by: null, at: BEFORE, confidence: "likely", basis: "name" }),
        2: kept("two", null),
      },
    };
    // Now lin-a fits two, and one fits lin-b.
    const next = apply(doc, [[1, { account: "lin-b", confidence: "sure", basis: "verified-email" }], [2, { account: "lin-a", confidence: "likely", basis: "login" }]]);
    expect(next.doc.people[1]?.linear).toMatchObject({ account: { id: "lin-b" }, how: "email", confidence: "sure" });
    expect(next.doc.people[2]?.linear).toMatchObject({ account: { id: "lin-a" }, how: "login" });
    expect(next.doc.people[1]?.dropped).toBeUndefined();
  });

  it("leaves an admin's link, and an admin's Not linked, as they are", () => {
    const doc: PeopleDoc = {
      v: 1,
      people: {
        1: kept("one", { account: lin("lin-b", "B Person"), how: "admin", by: "an-admin", at: BEFORE }),
        2: kept("two", null, { noLink: { by: "an-admin", at: BEFORE } }),
      },
    };
    const next = apply(doc, [[1, { account: "lin-a", confidence: "sure", basis: "verified-email" }], [2, { account: "lin-b", confidence: "sure", basis: "verified-email" }]]);
    expect(next.doc).toBe(doc);
  });
});
