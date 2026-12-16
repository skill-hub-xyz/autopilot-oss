/**
 * The words people see for the server's values, and the colour each status takes.
 * This is the one place they are mapped.
 */
import { repoWord } from "@autopilot/core/screens";
import type {
  Gate,
  PullRef,
  Readiness,
  RepoCheck,
  RepoKey,
  Session,
  SetupItem,
  Status,
} from "../api/types";

/** A colour from the status system. status-pill.css gives each name its colours. */
export type Tone =
  | "neutral"
  | "primary"
  | "pending"
  | "success"
  | "error"
  | "completed"
  | "archived"
  /** Needs input: the brief's amber. */
  | "attention";

const STATUS_LABEL: Record<Status, string> = {
  queued: "Queued",
  agent_working: "Agent working",
  needs_you: "Needs you",
  failed: "Failed",
  blocked: "Blocked",
  merged: "Merged",
  done: "Done",
  cancelled: "Cancelled",
};

const STATUS_TONE: Record<Status, Tone> = {
  queued: "neutral",
  agent_working: "primary",
  needs_you: "pending",
  failed: "error",
  blocked: "error",
  merged: "completed",
  done: "completed",
  cancelled: "archived",
};

const PULL_LABEL: Record<PullRef["state"], string> = {
  open: "Open",
  merged: "Merged",
  closed: "Closed",
};

const GATE_LABEL: Record<Gate["kind"], string> = {
  ready_to_merge: "Ready to merge",
  questions: "Questions",
  blocked: "Blocked",
  session: "Needs you",
};

const READINESS_LABEL: Record<Readiness, string> = {
  ready: "Ready",
  needs_input: "Needs input",
  not_suitable: "Not suitable",
};

const READINESS_TONE: Record<Readiness, Tone> = {
  ready: "primary",
  needs_input: "pending",
  not_suitable: "archived",
};

const SETUP_STATE_LABEL: Record<SetupItem["state"], string> = {
  connected: "Connected",
  missing: "Not set up",
  unchecked: "Not checked yet",
};

const SETUP_STATE_TONE: Record<SetupItem["state"], Tone> = {
  connected: "success",
  missing: "pending",
  unchecked: "neutral",
};

const CHECK_LABEL: Record<RepoCheck["key"], string> = {
  pr_checks: "PR checks",
  tests: "Tests",
  deploy: "Deploy",
  agent_notes: "Agent notes",
};

const ROLE_LABEL: Record<Session["role"], string> = {
  admin: "Admin",
  member: "Member",
};

// The types say every value is known. A newer server may still send one that is not, and
// then the value itself is shown rather than nothing.
function lookUp(labels: Record<string, string>, value: string): string {
  return labels[value] ?? value;
}

export function statusLabel(status: Status): string {
  return lookUp(STATUS_LABEL, status);
}

export function statusTone(status: Status): Tone {
  return (STATUS_TONE as Record<string, Tone | undefined>)[status] ?? "neutral";
}

/** The dot pulses for work the agent is doing right now, and for nothing else. */
export function statusPulses(status: Status): boolean {
  return status === "agent_working";
}

export function repoLabel(repo: RepoKey): string {
  return repoWord(repo);
}

export function pullStateLabel(state: PullRef["state"]): string {
  return lookUp(PULL_LABEL, state);
}

export function gateLabel(kind: Gate["kind"]): string {
  return lookUp(GATE_LABEL, kind);
}

/**
 * Blocked is an error. A session that waits on the person's answer has the amber of needs
 * input, as on its run's page. Every other gate is simply waiting on a person.
 */
export function gateTone(kind: Gate["kind"]): Tone {
  return kind === "blocked" ? "error" : kind === "session" ? "attention" : "pending";
}

export function readinessLabel(readiness: Readiness): string {
  return lookUp(READINESS_LABEL, readiness);
}

export function readinessTone(readiness: Readiness): Tone {
  return (READINESS_TONE as Record<string, Tone | undefined>)[readiness] ?? "neutral";
}

/**
 * What the backlog's rules found, said as what happens before a session starts on the ticket
 * (see canStart). A ticket that lacks details starts all the same: Claude asks for them.
 */
const START_NOTE: Record<string, string> = {
  "Has acceptance criteria": "Clear, with acceptance criteria.",
  "Has Figma links, but Figma could not be checked":
    "Clear, with acceptance criteria. It links a Figma design, and whether Figma is connected could not be checked.",
  "No description": "No description. Claude will ask what it needs.",
  "Asks a question": "Asks a question. Claude will ask what you want done.",
  "Too short to act on": "Too short to act on. Claude will ask what it needs.",
  "Too long for one run": "Long for one session. Claude will ask what matters most.",
  "Many tasks: split it": "Many tasks for one session. Claude will ask which come first.",
  "No acceptance criteria": "No acceptance criteria. Claude will ask what done means.",
  "Has Figma links, but Figma is not connected":
    "Links a Figma design, but Figma is not connected. Claude cannot open it, and will ask.",
  "In progress in Linear": "In progress in Linear: someone has it.",
  "Infrastructure work": "Infrastructure stays out of Autopilot.",
};

/**
 * The rules' reason for a ticket, as a sentence about starting it. A reason this app does not
 * know is shown as it came, and so is any reason with a readiness it does not know: what
 * happens to such a ticket is not this app's to say.
 */
export function startNote({ readiness, reason }: { readiness: string; reason: string }): string {
  if (!Object.hasOwn(READINESS_LABEL, readiness)) return reason;
  const split = /^Split into (\d+ tickets?)$/.exec(reason);
  if (split) return `Split into ${split[1]}. Start those.`;
  return Object.hasOwn(START_NOTE, reason) ? (START_NOTE[reason] ?? reason) : reason;
}

export function setupStateLabel(state: SetupItem["state"]): string {
  return lookUp(SETUP_STATE_LABEL, state);
}

export function setupStateTone(state: SetupItem["state"]): Tone {
  return (SETUP_STATE_TONE as Record<string, Tone | undefined>)[state] ?? "neutral";
}

export function checkLabel(key: RepoCheck["key"]): string {
  return lookUp(CHECK_LABEL, key);
}

export function roleLabel(role: Session["role"]): string {
  return lookUp(ROLE_LABEL, role);
}

/** The name an actor mark stands for: "Agent", or the person's name when it is known. */
export function actorName(actor: "agent" | "person", who: string | null): string {
  return actor === "agent" ? "Agent" : (who ?? "Person");
}
