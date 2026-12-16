import { describe, expect, it } from "vitest";
import { readFragment } from "../src/api/fragment";
import type { Gate, RepoKey, Session, Status } from "../src/api/types";
import { formatAge, formatAgo, initials, plural } from "../src/lib/format";
import {
  actorName,
  gateLabel,
  repoLabel,
  roleLabel,
  startNote,
  statusLabel,
  statusPulses,
} from "../src/lib/labels";
import { isSafeHref } from "../src/lib/links";
import { DAY, HANDOFF, HOUR, MINUTE, NOW, TOKEN, ago } from "./support";

describe("formatAge", () => {
  it('says "just now" for less than a minute', () => {
    expect(formatAge(ago(0), NOW)).toBe("just now");
    expect(formatAge(ago(MINUTE - 1), NOW)).toBe("just now");
  });

  it("counts whole minutes up to an hour", () => {
    expect(formatAge(ago(MINUTE), NOW)).toBe("1 min");
    expect(formatAge(ago(5 * MINUTE), NOW)).toBe("5 min");
    expect(formatAge(ago(6 * MINUTE - 1), NOW)).toBe("5 min");
    expect(formatAge(ago(HOUR - 1), NOW)).toBe("59 min");
  });

  it("counts whole hours up to a day", () => {
    expect(formatAge(ago(HOUR), NOW)).toBe("1 h");
    expect(formatAge(ago(3 * HOUR), NOW)).toBe("3 h");
    expect(formatAge(ago(DAY - 1), NOW)).toBe("23 h");
  });

  it("counts whole days after that", () => {
    expect(formatAge(ago(DAY), NOW)).toBe("1 d");
    expect(formatAge(ago(2 * DAY), NOW)).toBe("2 d");
    expect(formatAge(ago(3 * DAY - 1), NOW)).toBe("2 d");
    expect(formatAge(ago(400 * DAY), NOW)).toBe("400 d");
  });

  it('reads a time in the future as "just now"', () => {
    expect(formatAge(ago(-5 * MINUTE), NOW)).toBe("just now");
  });

  it("gives nothing for a time it cannot read", () => {
    expect(formatAge("not a time", NOW)).toBe("");
    expect(formatAge("", NOW)).toBe("");
  });
});

describe("formatAgo", () => {
  it('adds "ago" to everything but "just now"', () => {
    expect(formatAgo(ago(10), NOW)).toBe("just now");
    expect(formatAgo(ago(5 * MINUTE), NOW)).toBe("5 min ago");
    expect(formatAgo(ago(3 * HOUR), NOW)).toBe("3 h ago");
    expect(formatAgo("not a time", NOW)).toBe("");
  });
});

describe("initials and plural", () => {
  it("takes up to two initials from a name or a login", () => {
    expect(initials("Sample Person")).toBe("SP");
    expect(initials("sample-person")).toBe("SP");
    expect(initials("one two three")).toBe("OT");
    expect(initials("sample-person", 1)).toBe("S");
    expect(initials("  ")).toBe("");
    expect(initials(null)).toBe("");
  });

  it("picks the word for the count", () => {
    expect(plural(0, "ticket")).toBe("0 tickets");
    expect(plural(1, "ticket")).toBe("1 ticket");
    expect(plural(3, "ticket")).toBe("3 tickets");
  });
});

describe("labels", () => {
  it("names every status", () => {
    const labels: Record<Status, string> = {
      queued: "Queued",
      agent_working: "Agent working",
      needs_you: "Needs you",
      failed: "Failed",
      blocked: "Blocked",
      merged: "Merged",
      done: "Done",
      cancelled: "Cancelled",
    };
    for (const [status, label] of Object.entries(labels)) {
      expect(statusLabel(status as Status)).toBe(label);
    }
  });

  it("pulses for the agent working and for nothing else", () => {
    const pulsing = (
      ["queued", "agent_working", "needs_you", "failed", "blocked", "merged", "done", "cancelled"] as const
    ).filter(statusPulses);
    expect(pulsing).toEqual(["agent_working"]);
  });

  it("names every repository, gate and role", () => {
    const repos: Record<RepoKey, string> = { backend: "Backend", mobile: "Mobile", web: "Web" };
    for (const [repo, label] of Object.entries(repos)) {
      expect(repoLabel(repo as RepoKey)).toBe(label);
    }
    const gates: Record<Gate["kind"], string> = {
      ready_to_merge: "Ready to merge",
      questions: "Questions",
      blocked: "Blocked",
      session: "Needs you",
    };
    for (const [kind, label] of Object.entries(gates)) {
      expect(gateLabel(kind as Gate["kind"])).toBe(label);
    }
    const roles: Record<Session["role"], string> = {
      admin: "Admin",
      member: "Member",
    };
    for (const [role, label] of Object.entries(roles)) {
      expect(roleLabel(role as Session["role"])).toBe(label);
    }
  });

  it("shows a value it does not know as it came", () => {
    expect(statusLabel("on_hold" as Status)).toBe("on_hold");
    // A short name is the admin's own, in Settings, Repositories: shown with a capital, as the three first ones.
    expect(repoLabel("desktop" as RepoKey)).toBe("Desktop");
  });

  it("says what happens before a ticket starts, for each reason the rules give", () => {
    const notes: [string, string, string][] = [
      ["ready", "Has acceptance criteria", "Clear, with acceptance criteria."],
      ["needs_input", "No description", "No description. Claude will ask what it needs."],
      ["needs_input", "Asks a question", "Asks a question. Claude will ask what you want done."],
      ["needs_input", "Too short to act on", "Too short to act on. Claude will ask what it needs."],
      ["needs_input", "Too long for one run", "Long for one session. Claude will ask what matters most."],
      ["needs_input", "Many tasks: split it", "Many tasks for one session. Claude will ask which come first."],
      ["needs_input", "No acceptance criteria", "No acceptance criteria. Claude will ask what done means."],
      [
        "needs_input",
        "Has Figma links, but Figma is not connected",
        "Links a Figma design, but Figma is not connected. Claude cannot open it, and will ask.",
      ],
      ["not_suitable", "In progress in Linear", "In progress in Linear: someone has it."],
      ["not_suitable", "Split into 1 ticket", "Split into 1 ticket. Start those."],
      ["not_suitable", "Split into 4 tickets", "Split into 4 tickets. Start those."],
      ["not_suitable", "Infrastructure work", "Infrastructure stays out of Autopilot."],
    ];
    for (const [readiness, reason, note] of notes) expect(startNote({ readiness, reason })).toBe(note);
  });

  it("shows a reason it does not know as it came, and any reason with a readiness it does not know", () => {
    expect(startNote({ readiness: "needs_input", reason: "Names no screen" })).toBe("Names no screen");
    // Not a reason at all, only a name every object has.
    expect(startNote({ readiness: "needs_input", reason: "constructor" })).toBe("constructor");
    // A newer server's readiness: whether Claude asks is not this app's to say.
    expect(startNote({ readiness: "later", reason: "No acceptance criteria" })).toBe("No acceptance criteria");
  });

  it("names an actor", () => {
    expect(actorName("agent", null)).toBe("Agent");
    expect(actorName("agent", "sample-admin")).toBe("Agent");
    expect(actorName("person", "sample-admin")).toBe("sample-admin");
    expect(actorName("person", null)).toBe("Person");
  });
});

describe("isSafeHref", () => {
  it("takes an address that starts with https://", () => {
    expect(isSafeHref("https://example.com/linear/ENG-901")).toBe(true);
  });

  it("takes nothing else", () => {
    const refused: unknown[] = [
      "http://example.com/",
      "javascript:alert(1)",
      "JavaScript:alert(1)",
      "data:text/html,<p>x</p>",
      "//example.com/",
      "/linear/ENG-901",
      "example.com",
      " https://example.com/",
      "HTTPS://example.com/",
      "",
      null,
      undefined,
      42,
      { href: "https://example.com/" },
    ];
    for (const href of refused) expect(isSafeHref(href)).toBe(false);
  });
});

describe("readFragment", () => {
  it("reads a hand-off", () => {
    expect(readFragment(`#handoff=${HANDOFF}`)).toEqual({ kind: "handoff", token: HANDOFF });
    expect(readFragment(`#handoff=${"a".repeat(20)}`).kind).toBe("handoff");
    expect(readFragment(`#handoff=${"a".repeat(2000)}`).kind).toBe("handoff");
  });

  it("ignores everything else", () => {
    const ignored = [
      "",
      "#",
      "#main",
      "#handoff",
      "#handoff=",
      `#handoff=${"a".repeat(19)}`,
      `#handoff=${"a".repeat(2001)}`,
      `#handoff=${HANDOFF}&next=/settings`,
      `#handoff=${HANDOFF} `,
      `#handoff=${HANDOFF}%20`,
      `#handoff=<script>alert(1)</script>-padding`,
      `#Handoff=${HANDOFF}`,
      `#x&handoff=${HANDOFF}`,
      `?handoff=${HANDOFF}`,
      // A session is never read from an address, and neither is a refusal.
      `#session=${TOKEN}`,
      `#token=${TOKEN}`,
      "#denied=sample-person",
    ];
    for (const hash of ignored) expect(readFragment(hash)).toEqual({ kind: "none" });
  });
});
