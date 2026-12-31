import { createHash } from "node:crypto";
import { LaunchConflict, type TaskState, type TaskSummary } from "@autopilot/connectors/aws";
import type { GitHubPerson, MergedPull, PullState } from "@autopilot/connectors/github";
import { HttpError } from "@autopilot/connectors/http";
import type { BlockingIssue, BoardIssue, BoardNote, LinearIssue, OpenIssue } from "@autopilot/connectors/linear";
import type { WebSetting } from "../src/config";
import { handle } from "../src/handler";
import { IMPORT_MS, SINCE_KEY, keepingNotes, ownNotes, ownNotesKey, readCopy, type CopyObjects, type OwnNote, type OwnNotesCopy } from "../src/own-notes";
import type { LinearPort } from "../src/ports";
import type { HttpResponse } from "../src/http";
import {
  emptyWebMemory,
  type Deps,
  type NextJob,
  type StartJob,
  type WatchJob,
} from "../src/ports";
import { recentDecisions } from "../src/recent";
import { memoryConfigStore, type ConfigStore } from "../src/store";
import { isBucketKey } from "@autopilot/core";
import type { SeenRepository } from "@autopilot/core/security";
import type { OpsPort, TaggedObjects } from "../src/web/ops/port";
import type { SecurityObjects, SecurityPort } from "../src/web/security/port";
import type { OwnTokenSecrets, TeamPort } from "../src/web/team/port";
import type { OrgAccess, OrgMember } from "@autopilot/connectors/github";
import type { LinearTeamPerson } from "@autopilot/connectors/linear";

/**
 * The world the control function's tests run in: a function wired to fakes of Linear,
 * GitHub, ECS and Secrets Manager, and what those fakes were asked to do.
 */

export const CLIENT_ID = "Iv23liTestClientId";
/** The stand-in's tokens that may read a pull request's diff: those for contents and pull requests both. */
const DIFF_TOKENS: readonly string[] = ["token-review", "token-write"];
export const WEBHOOK_SECRET = "linear-webhook-signing-secret";
export const RUN_KEY = "k".repeat(40);
export const HOST = "abc123xyz.lambda-url.us-east-1.on.aws";
export const BASE = `https://${HOST}`;
export const NOW = 1_800_000_000_000;
export const TASK_ARN = "arn:aws:ecs:us-east-1:111111111111:task/acme-production/0123abcd";
/** The ARN of the nth task the stand-in for ECS starts, counted from 1. */
export const taskArn = (nth: number) => (nth === 1 ? TASK_ARN : `${TASK_ARN}-${nth}`);
export const REPO = "acme/site";
export const BRANCH = "autopilot/eng-42-replace-manifest-placeholders";

export const ISSUE_ID = "issue-uuid-1";
export const ISSUE: LinearIssue = {
  id: ISSUE_ID,
  identifier: "ENG-42",
  title: "[FE-web] Replace manifest placeholders",
  description: "Change short_name and name.",
  url: "https://linear.app/acme/issue/ENG-42/replace-manifest-placeholders",
  teamKey: "ENG",
  labels: [
    { id: "label-auto", name: "Autopilot" },
    { id: "label-bug", name: "Bug" },
  ],
};

export interface World {
  issue: LinearIssue | null;
  running: number;
  tasksForIssue: string[];
  installationId: number | null;
  branchExists: boolean;
  /** How ECS describes a task. Null: it does not know the task (yet). */
  taskState: TaskState | null;
  /** How ECS describes one task in particular, by task ARN, where that differs. */
  taskStates: Record<string, TaskState | null>;
  /** Client tokens ECS refuses without naming a task: it holds them, and for no task. */
  heldForNoTask: string[];
  recentTasks: TaskSummary[];
  launchError?: Error;
  describeError?: Error;
  secretsError?: Error;
  /** Linear refuses to list the ticket's comments. */
  commentsError?: Error;
  /** The web app's settings. Off unless a test turns them on. */
  web: WebSetting;
  /** The GitHub App's client secret, once it has been stored. */
  clientSecret?: string;
  /** What Linear answers when Home asks for the labelled tickets. */
  board: BoardIssue[];
  boardError?: Error;
  /**
   * The same tickets as `board`, listed lightly a page at a time (labelledTickets): every one, or
   * these when set. `labelledPage`: how many a page gives, at most what is asked. `labelledError`:
   * the page, counted from 0, that Linear refuses, and with what.
   */
  labelled?: BoardIssue[];
  labelledPage?: number;
  labelledError?: { page: number; error: Error };
  /** Every note of a ticket, by the ticket's id, for a ticket that has more than the board brings. */
  allNotes: Record<string, BoardNote[]>;
  /**
   * ECS lists a task only a moment after it was started. Until this many launches have been
   * asked for, none of them is answered: so requests that overlap all get past the checks
   * that come before a launch, as they can in life.
   */
  launchesAtOnce?: number;
  /** How each pull request stands, by number. One that is not here does not exist. */
  pulls: Record<number, PullState>;
  pullError?: Error;
  /** What each pull request changes, by number. One that is not here has no diff to give. */
  diffs: Record<number, string>;
  diffError?: Error;
  /** What each commit, by its id, changes against its base, as a diff (RepoPort.commitDiff). */
  commitDiffs?: Record<string, string>;
  /** Repositories the GitHub App is not installed on, by name. */
  notInstalledOn: string[];
  /** Branches that exist already, as "<repository name>:<branch>". */
  branches: string[];
  /** The run each task was started for, by task ARN. */
  taskRuns: Record<string, string>;
  /** Who GitHub says is signing in. Null when it does not accept the code. */
  person: GitHubPerson | null;
  /** What Linear answers when Home asks for the team's open tickets. */
  open: OpenIssue[];
  openMore?: boolean;
  openError?: Error;
  /** The team has no label named autopilot. */
  noLabel?: boolean;
  /** How many pull requests are open, by repository name. */
  openPulls: Record<string, number>;
  /** Pull requests that were merged, by repository name. */
  merged: Record<string, MergedPull[]>;
  /** GitHub refuses to list pull requests. */
  listError?: Error;
  /** GitHub has more open, or more merged, pull requests than are read. */
  pullsMore?: boolean;
  mergedMore?: boolean;
  /** GitHub left some of a repository's files out of its list. */
  truncated?: boolean;
  /** Each repository's files on its default branch, by name: the text of each, by path. */
  files: Record<string, Record<string, string>>;
  /** GitHub refuses to list a repository's files. */
  treeError?: Error;
  /** ECS refuses to answer. */
  ecsError?: Error;
  /** The tickets Linear has as blocking each ticket, by the blocked ticket's id. */
  blockedBy: Record<string, BlockingIssue[]>;
  /** Linear takes no note: what it answers. */
  postError?: Error;
  /** Linear refuses to say what blocks a ticket. */
  blockedByError?: Error;
  /** How many times a held ticket was looked at in Linear (ticketBlocks). */
  linearCalls?: number;
  /** Tickets besides `issue`, by id: Linear gives each by its own id. */
  others: Record<string, LinearIssue>;
  /** The key's own comments on tickets besides `issue`, by id. What is posted on one is added here. */
  notesOf: Record<string, string[]>;
  /**
   * Comments the key's own account has on a ticket that Autopilot here did not write: another
   * install's, with the same key. Linear gives them as the key's own; Autopilot's record of its
   * notes never takes them in.
   */
  foreign?: Record<string, BoardNote[]>;
  /**
   * Off: Autopilot's record of its notes is only what it wrote and made from Linear, as in
   * production. On (the default): every note a test puts on the fake Linear as the key's own is
   * Autopilot's, kept in its record too, as if Autopilot had written it then (own-notes.ts).
   */
  linked?: boolean;
  /** When Autopilot's record of its notes began (config/notes/since.json). Left out: NOTES_SINCE. */
  notesSince?: string;
  /** Autopilot's storage fails to read or write its record of its notes. */
  copyError?: Error;
  /** How long a page of many tickets spends making their records (own-notes.ts IMPORT_MS). */
  importMs?: number;
  /** How long the fake Linear takes to read a ticket's own comments, in milliseconds. */
  ownCommentsMs?: number;
  /** GitHub refuses to open a pull request with the App's token: its status. */
  openPullStatus?: number;
}

/**
 * A port no test here has faked: anything asked of it fails, naming what was asked. An area's
 * own tests put their fake in its place.
 */
export function unfaked<T extends object>(area: string): T {
  return new Proxy({} as T, {
    get: (_target, name) => {
      // Not a promise: `await deps.ui.runs` must not call `then`.
      if (name === "then") return undefined;
      return () => {
        throw new Error(`The ${area} port's ${String(name)} is not faked in this test`);
      };
    },
  });
}

/**
 * The bucket's conditional writes, in memory: a value's ETag is its JSON. As the store does, a
 * write turned down counts as done when the key holds what was written.
 */
/**
 * The real object store refuses a key that is not one of the bucket's (isBucketKey in core), so
 * the stores the tests use refuse it the same way: a key built from a branch or a repository
 * that the bucket would not take fails here, and not first in production.
 */
export function checkedKey(key: string): string {
  if (!isBucketKey(key)) throw new Error(`Not a key Autopilot uses: ${key}`);
  return key;
}

export function taggedObjects(saved: Map<string, unknown> = new Map()): TaggedObjects & { saved: Map<string, unknown> } {
  const tagOf = (value: unknown) => JSON.stringify(value);
  return {
    saved,
    getJsonTagged: async (key) => {
      checkedKey(key);
      const value = saved.get(key);
      return value === undefined ? null : { value: structuredClone(value), etag: tagOf(value) };
    },
    putJsonIf: async (key, value, condition) => {
      checkedKey(key);
      const there = saved.get(key);
      const holds = "ifNoneMatch" in condition ? there === undefined : there !== undefined && tagOf(there) === condition.ifMatch;
      if (!holds) return there !== undefined && tagOf(there) === tagOf(value) ? tagOf(there) : null;
      saved.set(key, structuredClone(value));
      return tagOf(value);
    },
  };
}

/**
 * The bucket as Security uses it, in memory, on the same map as taggedObjects: what a worker
 * uploaded is a string at its key, and every address is the key's own, so a test can tell
 * which object was signed.
 */
export function securityObjects(saved: Map<string, unknown> = new Map()): SecurityObjects & { saved: Map<string, unknown> } {
  const textOf = (value: unknown) => (typeof value === "string" ? value : JSON.stringify(value));
  return {
    ...taggedObjects(saved),
    getBytes: async (key, maxBytes) => {
      checkedKey(key);
      const value = saved.get(key);
      if (value === undefined) return null;
      const bytes = Buffer.from(textOf(value), "utf8");
      if (bytes.length > maxBytes) throw new Error(`${key} is larger than Autopilot reads`);
      return new Uint8Array(bytes);
    },
    sizeOf: async (key) => {
      checkedKey(key);
      const value = saved.get(key);
      return value === undefined ? null : Buffer.byteLength(textOf(value), "utf8");
    },
    putJson: async (key, value) => {
      saved.set(checkedKey(key), structuredClone(value));
    },
    uploadUrl: async (key, _contentType, seconds, exact) =>
      `https://bucket.test/${checkedKey(key)}?put=${seconds}${exact ? `&bytes=${exact.bytes}` : ""}`,
    downloadUrl: async (key, seconds) => `https://bucket.test/${checkedKey(key)}?get=${seconds}`,
  };
}

/**
 * Security's port over a bucket (or none), with a GitHub App that sees the repositories given.
 * Nothing reads GitHub's alerts or a branch's head unless a test says what they are.
 */
export function securityPortWith(
  objects: SecurityObjects | null,
  repositories: SeenRepository[] = [],
  change: Partial<SecurityPort> = {},
): SecurityPort {
  let made = 0;
  return {
    objects,
    repositories: async () => ({ repositories: structuredClone(repositories), more: false }),
    head: async () => {
      throw new Error("The security port's head is not faked in this test");
    },
    alerts: async () => {
      throw new Error("The security port's alerts is not faked in this test");
    },
    // Not random: each call gives the next of a fixed row, so a test can name what was made.
    randomHex: (bytes) => (++made).toString(16).padStart(2, "0").repeat(bytes),
    memory: {},
    ...change,
  };
}

/** The ops port with only its bucket writes faked: a stopped run's ending is claimed with them (restart.ts). */
function opsWithWrites(writes: TaggedObjects): OpsPort {
  const rest = unfaked<OpsPort>("ops");
  return new Proxy(rest, { get: (target, name) => (name === "writes" ? writes : Reflect.get(target, name)) });
}

/**
 * When the world's record of notes began: far after the tests' now, so every note a test seeds on
 * the fake Linear is from before the cut-over, and makes the record. A test of another install's
 * notes sets `notesSince` before them.
 */
export const NOTES_SINCE = new Date(NOW + 10 * 365 * 24 * 3_600_000).toISOString();

/**
 * The bucket's record of notes, in memory. Linked (the world's default), every note a test puts
 * on the fake Linear as the key's own counts as Autopilot's: a read of a ticket's record finds
 * it there, in Linear's order, with what Autopilot wrote and Linear does not have after it. The
 * coordinator's rule for tests that seed a note after a ticket's first read, in one place. Not
 * linked, the record is only what Autopilot wrote and made from Linear, as in production.
 */
function linkedCopies(
  memory: ReturnType<typeof taggedObjects>,
  world: Pick<World, "linked" | "copyError" | "notesSince">,
  seeds: (issueId: string) => BoardNote[],
  written: ReadonlySet<string>,
): CopyObjects & { saved: Map<string, unknown> } {
  memory.saved.set(SINCE_KEY, { v: 1, at: world.notesSince ?? NOTES_SINCE });
  const tagOf = (value: unknown) => JSON.stringify(value);
  return {
    saved: memory.saved,
    getJsonTagged: async (key, options) => {
      if (world.copyError) throw world.copyError;
      const read = await memory.getJsonTagged(key, options);
      const issueId = /^config\/notes\/tickets\/(.+)\.json$/.exec(key)?.[1];
      if (read === null || issueId === undefined || world.linked === false) return read;
      const copy = readCopy(read.value);
      if (!copy?.imported) return read;
      const synced = linked(copy, seeds(issueId), written);
      if (tagOf(synced) === read.etag) return read;
      memory.saved.set(key, synced);
      return { value: structuredClone(synced), etag: tagOf(synced) };
    },
    putJsonIf: async (key, value, condition, options) => {
      if (world.copyError) throw world.copyError;
      return await memory.putJsonIf(key, value, condition, options);
    },
  };
}

/** The record as Linear's own comments say, with what Autopilot wrote and Linear lacks after them. */
function linked(copy: OwnNotesCopy, seeds: readonly BoardNote[], written: ReadonlySet<string>): OwnNotesCopy {
  const byId = new Map<string, OwnNote>();
  for (const entry of copy.entries) {
    byId.set(entry.id, entry);
    if (entry.linearId) byId.set(entry.linearId, entry);
  }
  // Each seed the record lacks goes after the entry the seed before it matched.
  const matched = new Map<OwnNote, string>();
  const after = new Map<OwnNote | null, OwnNote[]>();
  let previous: OwnNote | null = null;
  for (const seed of seeds) {
    const entry = byId.get(seed.id);
    if (entry && !matched.has(entry)) {
      matched.set(entry, seed.createdAt);
      previous = entry;
    } else if (!entry) {
      const group = after.get(previous) ?? [];
      group.push({ id: seed.id, at: seed.createdAt, body: seed.body, posted: seed.createdAt });
      after.set(previous, group);
    }
  }
  const entries: OwnNote[] = [...(after.get(null) ?? [])];
  for (const entry of copy.entries) {
    const at = matched.get(entry);
    if (at !== undefined) entries.push({ ...entry, at });
    // What Autopilot wrote stays where it was, whether Linear has it on this ticket's list or not.
    else if (!entry.posted || written.has(entry.id)) entries.push(entry);
    else continue;
    entries.push(...(after.get(entry) ?? []));
  }
  return { ...copy, entries };
}

export function setup(change: Partial<World> = {}) {
  const world: World = {
    issue: structuredClone(ISSUE),
    running: 0,
    tasksForIssue: [],
    installationId: 77,
    branchExists: false,
    taskState: { lastStatus: "RUNNING" },
    taskStates: {},
    heldForNoTask: [],
    recentTasks: [],
    web: { state: "off" },
    board: [],
    allNotes: {},
    pulls: {},
    diffs: {},
    notInstalledOn: [],
    branches: [],
    taskRuns: {},
    person: null,
    open: [],
    openPulls: {},
    merged: {},
    files: {},
    blockedBy: {},
    others: {},
    notesOf: {},
    ...change,
  };
  // The ticket's comments. What is posted can be read back, as on the real ticket. These are the
  // key's own: what Autopilot and the web app wrote. A comment a person wrote in Linear
  // (`personSays`) is never among them, as Linear's isMe filter keeps it out of commentBodies.
  // Only `comments()` returns it, in its place in time.
  const comments: string[] = [];
  /** What people wrote on the ticket themselves, each after that many of the key's own comments. */
  const fromPeople: { after: number; body: string }[] = [];
  const personSays = (body: string) => {
    fromPeople.push({ after: comments.length, body });
  };
  /**
   * Settings a person changed in the web app: the pause switch, and so on. Runs at once is set to
   * 2, as a person may set it in Settings, so that a test can fill every agent slot. With nothing
   * kept there is no limit: a test of that deletes it.
   */
  const config: ConfigStore & { saved: Record<string, unknown> } = memoryConfigStore({
    "runs-at-once": { v: 1, limit: 2, by: "octo-cat", at: new Date(NOW).toISOString() },
  });
  const jobs: (StartJob | WatchJob | NextJob)[] = [];
  /** One entry for each task that was started. A request ECS refused, or had seen, is not here. */
  const launches: Parameters<Deps["launcher"]["launch"]>[0][] =
    [];
  /** What ECS remembers: the request it took under each client token, and the task it started. */
  const started = new Map<string, { request: string; taskArn: string }>();
  const waiting: string[] = [];
  const tokens: { repo: string | readonly string[]; access: string }[] = [];
  /** One entry per read of the secret: whether a fresh read was asked for. */
  const secretReads: boolean[] = [];
  /** What the function sent GitHub to learn who is signing in. */
  const exchanges: Parameters<Deps["identifyPerson"]>[0][] = [];
  /** One entry per question put to GitHub or Linear on behalf of the web app. */
  const asked: string[] = [];
  /** The tickets a label was put on, by id. */
  const labelled: string[] = [];
  /** What was posted to Linear under an id, in order. */
  const posts: { issueId: string; id: string; body: string }[] = [];
  /** The tickets whose own comments were read from Linear, to make their record. */
  const ownReads: string[] = [];
  /**
   * The ids Linear keeps the key's own comments under: a note posted under an id keeps it; one a
   * test put there has one made from its words and how many alike came before it.
   */
  const commentIds = new Map<string, string>();
  const idOf = (issueId: string, list: readonly string[], at: number) => {
    const body = list[at]!;
    const alike = list.slice(0, at).filter((each) => each === body).length;
    const place = `${issueId in world.notesOf ? issueId : "*"}\n${alike}\n${body}`;
    return commentIds.get(place) ?? `seed-${createHash("sha256").update(place).digest("hex").slice(0, 24)}`;
  };
  /** The ids of what Autopilot posted through its record. */
  const writtenIds = new Set<string>();
  const postedNote = (issueId: string, body: string, id?: string) => {
    if (id !== undefined) writtenIds.add(id);
    const list = issueId in world.notesOf ? world.notesOf[issueId]! : comments;
    if (id !== undefined) {
      const alike = list.filter((each) => each === body).length;
      commentIds.set(`${issueId in world.notesOf ? issueId : "*"}\n${alike}\n${body}`, id);
    }
    list.push(body);
  };
  /** Every comment on the ticket, in time order, people's too. */
  const everyComment = () => {
    const all: { body: string; mine: boolean; at: number }[] = [];
    for (let i = 0; i <= comments.length; i++) {
      for (const said of fromPeople) if (said.after === i) all.push({ body: said.body, mine: false, at: -1 });
      if (i < comments.length) all.push({ body: comments[i]!, mine: true, at: i });
    }
    return all.map((comment, i) => ({ ...comment, createdAt: new Date(NOW + i * 1_000).toISOString() }));
  };
  /** The key's own comments on a ticket that Autopilot wrote, as Linear has them, with their ids. */
  const autopilotsOwn = (issueId: string): BoardNote[] => {
    const all = world.allNotes[issueId];
    if (all) return structuredClone(all);
    const onBoard = world.board.find((issue) => issue.id === issueId);
    if (onBoard) return structuredClone(onBoard.notes);
    const notesOf = world.notesOf[issueId];
    if (notesOf) return notesOf.map((body, i) => ({ id: idOf(issueId, notesOf, i), body, createdAt: new Date(NOW + i * 1_000).toISOString() }));
    return everyComment()
      .filter((comment) => comment.mine)
      .map((comment) => ({ id: idOf(issueId, comments, comment.at), body: comment.body, createdAt: comment.createdAt }));
  };
  const foreignOn = (issueId: string): BoardNote[] => structuredClone(world.foreign?.[issueId] ?? []);
  const inTime = (notes: BoardNote[]) => notes.map((note, i) => ({ note, i })).sort((a, b) => a.note.createdAt.localeCompare(b.note.createdAt) || a.i - b.i).map(({ note }) => note);
  /** Autopilot's own record of its notes, in the bucket (own-notes.ts). */
  const own = linkedCopies(taggedObjects(), world, autopilotsOwn, writtenIds);

  /** Linear, as the function's tests have it. */
  const linearFake: LinearPort = {
      getIssue: async (id) => world.others[id] ?? Object.values(world.others).find((other) => other.identifier === id) ?? world.issue,
      sampleIssue: async () => world.issue,
      commentBodies: async (issueId) => {
        if (world.commentsError) throw world.commentsError;
        if (issueId in world.notesOf) {
          world.linearCalls = (world.linearCalls ?? 0) + 1;
          return [...world.notesOf[issueId]!];
        }
        return [...comments, ...foreignOn(issueId).map((note) => note.body)];
      },
      comments: async (issueId) => {
        if (world.commentsError) throw world.commentsError;
        return [
          ...everyComment().map(({ body, mine, createdAt, at }, i) => ({ id: mine ? idOf(issueId, comments, at) : `person-${i}`, body, mine, createdAt })),
          ...foreignOn(issueId).map((note) => ({ id: note.id, body: note.body, mine: true, createdAt: note.createdAt })),
        ].slice(-250);
      },
      createComment: async (issueId, body) => postedNote(issueId, body),
      // As Linear does: the note is kept under the id it is given.
      postNote: async (issueId, id, body) => {
        if (world.postError) throw world.postError;
        postedNote(issueId, body, id);
        posts.push({ issueId, id, body });
        return id;
      },
      ownComments: async (issueId) => {
        if (world.commentsError) throw world.commentsError;
        if (issueId in world.notesOf) world.linearCalls = (world.linearCalls ?? 0) + 1;
        ownReads.push(issueId);
        if (world.ownCommentsMs) await new Promise((resolve) => setTimeout(resolve, world.ownCommentsMs));
        return inTime([...autopilotsOwn(issueId), ...foreignOn(issueId)]);
      },
      ticketBlocks: async (issueId) => {
        world.linearCalls = (world.linearCalls ?? 0) + 1;
        if (world.blockedByError) throw world.blockedByError;
        const issue = world.others[issueId] ?? (world.issue?.id === issueId ? world.issue : null);
        if (!issue) return null;
        return { stateType: issue.stateType ?? "started", labels: issue.labels.map((label) => label.name), blockers: structuredClone(world.blockedBy[issueId] ?? []) };
      },
      blockedBy: async (issueId) => {
        if (world.blockedByError) throw world.blockedByError;
        return structuredClone(world.blockedBy[issueId] ?? []);
      },
      viewer: async () => ({ id: "user-1", name: "Someone" }),
      board: async (input) => {
        asked.push(`linear board ${input.teamKey} ${input.label}`);
        if (world.boardError) throw world.boardError;
        return structuredClone(world.board).map((issue) => ({ ...issue, notes: inTime([...issue.notes, ...foreignOn(issue.id)]) }));
      },
      labelledTickets: async (input) => {
        const page = input.after === null ? 0 : Number(input.after);
        asked.push(`linear labelled ${input.teamKey} ${input.label} page ${page}`);
        if (world.labelledError?.page === page) throw world.labelledError.error;
        const all = world.labelled ?? world.board;
        const size = Math.min(input.first, world.labelledPage ?? input.first);
        const tickets = all.slice(page * size, (page + 1) * size).map((issue) => ({ identifier: issue.identifier, stateType: issue.stateType, overAt: issue.overAt ?? null }));
        return { tickets, next: (page + 1) * size < all.length ? String(page + 1) : null };
      },
      notes: async (issueId) => {
        asked.push(`linear notes ${issueId}`);
        return inTime([...structuredClone(world.allNotes[issueId] ?? []), ...foreignOn(issueId)]);
      },
      openIssues: async (input) => {
        asked.push(`linear open ${input.teamKey}`);
        if (world.openError) throw world.openError;
        return { issues: structuredClone(world.open), more: world.openMore === true };
      },
      addLabel: async (issueId, _teamKey, name) => {
        asked.push(`linear label ${issueId} ${name}`);
        if (world.noLabel) return false;
        labelled.push(issueId);
        // As in Linear: the ticket has the label from now on.
        if (world.issue?.id === issueId) world.issue.labels.push({ id: "label-autopilot", name });
        return true;
      },
  };

  const deps: Deps = {
    env: {
      clusterArn: "arn:aws:ecs:us-east-1:111111111111:cluster/acme-production",
      taskDefinition: "autopilot-worker",
      containerName: "worker",
      subnetIds: ["subnet-a", "subnet-b"],
      securityGroupId: "sg-1",
      controlSecretId: "autopilot/control",
      teamKey: "ENG",
      functionName: "autopilot-control",
      build: "test-build",
      web: world.web,
      ui: {},
    },
    secrets: async (options) => {
      secretReads.push(options?.fresh === true);
      if (world.secretsError) throw world.secretsError;
      return {
        linearWebhookSecret: WEBHOOK_SECRET,
        linearApiKey: "linear-key",
        githubAppId: "12345",
        githubAppPrivateKey: "pem",
        runTokenKey: RUN_KEY,
        githubAppClientSecret: world.clientSecret,
      };
    },
    linear: async () => keepingNotes(linearFake, notes),
    githubApp: async () => ({
      describe: async () => {
        asked.push("github app");
        return { id: 12345, slug: "autopilot", clientId: CLIENT_ID };
      },
      repoInstallationId: async (_owner, repo) =>
        world.notInstalledOn.includes(repo) ? null : world.installationId,
      createRepoToken: async (_installationId, repo, access) => {
        tokens.push({ repo, access });
        return { token: `token-${access}`, expiresAt: "2030-01-01T00:00:00Z" };
      },
    }),
    repo: (token, owner, name) => ({
      info: async () => ({
        defaultBranch: "main",
        cloneUrl: `https://github.com/${name === "site" ? REPO : `${owner}/${name}`}.git`,
      }),
      branchExists: async (branch) =>
        world.branchExists || world.branches.includes(`${name}:${branch}`),
      pull: async (number) => {
        asked.push(`github pull ${name}#${number} with ${token}`);
        if (world.pullError) throw world.pullError;
        return world.pulls[number] ?? null;
      },
      pullsOnBranch: async (branch) => {
        asked.push(`github pulls on ${name}:${branch}`);
        if (world.pullError) throw world.pullError;
        return Object.values(world.pulls)
          .filter((pull) => pull.head?.ref === branch && (pull.head.repo === null || pull.head.repo.toLowerCase().endsWith(`/${name.toLowerCase()}`)))
          .sort((a, b) => b.number - a.number);
      },
      openPull: async (input) => {
        asked.push(`github open pull ${name}:${input.head} into ${input.base} with ${token}`);
        if (world.openPullStatus !== undefined) throw new HttpError("GitHub", world.openPullStatus, "refused");
        // GitHub numbers it after every one it has, and names the App's bot as its author.
        const number = Math.max(0, ...Object.keys(world.pulls).map(Number)) + 1;
        const url = `https://github.com/${owner}/${name}/pull/${number}`;
        world.pulls[number] = { number, url, state: "open", endedAt: null, mergedBy: null, head: { ref: input.head, repo: `${owner}/${name}` }, author: "autopilot[bot]" };
        return { url, number };
      },
      pullDiff: async (number) => {
        asked.push(`github diff ${name}#${number} with ${token}`);
        // As GitHub does for a private repository: a pull request's diff is its code, and a token
        // that reads pull requests alone is refused it, though it reads the pull request itself.
        if (!DIFF_TOKENS.includes(token)) {
          throw new HttpError("GitHub", 403, '{"message":"Resource not accessible by integration","status":"403"}');
        }
        if (world.diffError) throw world.diffError;
        return world.diffs[number] ?? null;
      },
      commitDiff: async (base, head) => {
        asked.push(`github compare ${name} ${base}...${head} with ${token}`);
        if (!DIFF_TOKENS.includes(token)) {
          throw new HttpError("GitHub", 403, '{"message":"Resource not accessible by integration","status":"403"}');
        }
        if (world.diffError) throw world.diffError;
        return world.commitDiffs?.[head] ?? null;
      },
      openPulls: async () => {
        asked.push(`github count ${name} with ${token}`);
        if (world.listError) throw world.listError;
        return { count: world.openPulls[name] ?? 0, more: world.pullsMore === true };
      },
      mergedPulls: async (since) => {
        asked.push(`github merged ${name} with ${token}`);
        if (world.listError) throw world.listError;
        const pulls = structuredClone(world.merged[name] ?? []).filter(
          (pull) => Date.parse(pull.mergedAt) >= since,
        );
        return { pulls, more: world.mergedMore === true };
      },
      tree: async () => {
        asked.push(`github tree ${name} with ${token}`);
        if (world.treeError) throw world.treeError;
        return { paths: Object.keys(world.files[name] ?? {}), truncated: world.truncated === true };
      },
      fileText: async (path) => {
        asked.push(`github file ${name}/${path} with ${token}`);
        return world.files[name]?.[path] ?? null;
      },
    }),
    botIdentity: async (slug) => ({
      name: `${slug}[bot]`,
      email: `999+${slug}[bot]@users.noreply.github.com`,
    }),
    launcher: {
      countRunning: async () => {
        if (world.ecsError) throw world.ecsError;
        return world.running;
      },
      findForIssue: async () => world.tasksForIssue,
      // As ECS does it: one task for a client token. The very same request gets the same
      // task again, and a different request under the token is refused.
      launch: async (input) => {
        if (world.launchError) throw world.launchError;
        if (world.launchesAtOnce) {
          waiting.push(input.clientToken);
          while (waiting.length < world.launchesAtOnce) await new Promise((r) => setTimeout(r, 1));
        }
        if (world.heldForNoTask.includes(input.clientToken)) throw new LaunchConflict([]);
        const request = JSON.stringify(input.environment);
        const held = started.get(input.clientToken);
        if (held) {
          if (held.request === request) return held.taskArn;
          throw new LaunchConflict([held.taskArn]);
        }
        // Every task has an ARN of its own. The first is the one the tests know by name.
        let nth = launches.length + 1;
        while (taskArn(nth) in world.taskRuns) nth++;
        const arn = taskArn(nth);
        started.set(input.clientToken, { request, taskArn: arn });
        launches.push(input);
        world.taskRuns[arn] = input.environment.AUTOPILOT_RUN_ID ?? "";
        return arn;
      },
      describe: async (taskArn) => {
        if (world.describeError) throw world.describeError;
        const state = taskArn in world.taskStates ? world.taskStates[taskArn]! : world.taskState;
        const runId = world.taskRuns[taskArn];
        return state && runId ? { ...state, runId } : state;
      },
      recentTasks: async () => world.recentTasks,
    },
    enqueue: async (job) => {
      jobs.push(job);
    },
    now: () => NOW,
    // No test reaches OpenAI: one that reads its billing gives its own made-up OpenAI (openai-fake.ts).
    fetchOpenAI: async (url) => {
      throw new Error(`unexpected request to ${url}`);
    },
    // Nor GitHub as a person: a test of that gives its own made-up GitHub (github-person.test.ts).
    fetchGitHubAsPerson: async (url) => {
      throw new Error(`unexpected request to ${url}`);
    },
    sleep: async () => undefined,
    recent: recentDecisions(() => NOW),
    identifyPerson: async (input) => {
      exchanges.push(input);
      return world.person;
    },
    // A copy that has read the team set in Settings once, and the repositories: a cold copy is tried in connectors-config.test.ts.
    webMemory: { ...emptyWebMemory(), teamRead: true, reposRead: true },
    ui: {
      objects: null,
      store: config,
      // No bucket writes: the daily sums are kept by nothing. A test that reads them gives its own.
      development: new Proxy(unfaked<object>("development"), { get: (target, name) => (name === "writes" ? undefined : Reflect.get(target, name)) }) as never,
      runs: unfaked("runs"),
      review: unfaked("review"),
      tickets: unfaked("tickets"),
      settings: unfaked("settings"),
      connectors: unfaked("connectors"),
      ops: opsWithWrites(taggedObjects()),
      // No bucket: nothing is pushed. A test that pushes gives its own.
      alerts: {
        objects: null,
        send: async () => 201,
      },
      // No bucket: Security keeps nothing and its part of the tick does nothing. Its own tests give theirs.
      security: securityPortWith(null),
      // No bucket: only the accounts set at install come in, and no one's Linear account is kept. team.test.ts gives its own.
      team: teamPortWith(null),
    },
  };
  // One record for the function, as in production: it reads the clock and its recent decisions as the test sets them.
  const notes = ownNotes(
    own,
    {
      now: () => deps.now(),
      recent: { note: (what, outcome) => deps.recent.note(what, outcome), list: () => deps.recent.list() },
      linear: async () => linearFake,
    },
    { importMs: () => world.importMs ?? IMPORT_MS },
  );
  deps.ownNotes = notes;
  return {
    deps,
    config,
    world,
    comments,
    own,
    notes,
    linearFake,
    posts,
    ownReads,
    /**
     * Makes Autopilot's record of a ticket's notes again from Linear's, as they stand: for a test
     * whose ticket's notes are rewritten, which in Linear alone would change nothing now.
     */
    rereadNotes: (issueId = ISSUE_ID) => {
      own.saved.delete(ownNotesKey(issueId)!);
    },
    personSays,
    jobs,
    launches,
    tokens,
    secretReads,
    exchanges,
    asked,
    labelled,
  };
}

export function httpEvent(
  method: string,
  path: string,
  body = "",
  headers: Record<string, string> = {},
  host = HOST,
) {
  // As Lambda hands it over: the query apart from the path.
  const [rawPath = "", rawQueryString = ""] = path.split("?");
  return {
    version: "2.0",
    rawPath,
    rawQueryString,
    headers,
    body,
    isBase64Encoded: false,
    requestContext: { domainName: host, http: { method, path: rawPath } },
  };
}

export const http = async (event: unknown, deps: Deps) =>
  (await handle(event, deps)) as HttpResponse;

export const noted = (deps: Deps) => deps.recent.list().map((d) => `${d.what} | ${d.outcome}`);

/** What a made-up GitHub organization and Linear team answer, for the team's checks. */
export interface MadeUpOrg {
  /** The App on the organization. Null: not installed there. */
  access: OrgAccess | null;
  members: OrgMember[];
  linear: LinearTeamPerson[];
  /** Set: GitHub does not answer, with this. */
  down?: Error;
  /** Set: Linear does not answer, with this. */
  linearDown?: Error;
  /** What was asked, in order: "access", "members", "membership <login>", "linear <team>". */
  asked: string[];
}

export const madeUpOrg = (over: Partial<MadeUpOrg> = {}): MadeUpOrg => ({
  access: { installationId: 5, members: true, asksMembers: true, installationUrl: "https://github.com/organizations/example-org/settings/installations/5", permissionsUrl: "https://github.com/settings/apps/autopilot/permissions" },
  members: [],
  linear: [],
  asked: [],
  ...over,
});

/**
 * Each person's own Claude token secret, made up: what each secret holds, by name, and every call
 * in order ("describe <name>", "put <name>", "remove <name>", "read <name>"). `denied`: AWS refuses every call
 * for want of permission, as before the infrastructure change.
 */
export interface MadeUpTokenSecrets extends OwnTokenSecrets {
  held: Map<string, string>;
  calls: string[];
  denied: boolean;
}

export function madeUpTokenSecrets(prefix = "example/autopilot/people/"): MadeUpTokenSecrets {
  const refusal = () => Object.assign(new Error("User is not authorized to perform: secretsmanager:CreateSecret"), { name: "AccessDeniedException" });
  const made: MadeUpTokenSecrets = {
    prefix,
    held: new Map(),
    calls: [],
    denied: false,
    describe: async (name) => {
      made.calls.push(`describe ${name}`);
      if (made.denied) throw refusal();
      return made.held.has(name) ? { createdAt: null, changedAt: null } : null;
    },
    put: async (name, text) => {
      made.calls.push(`put ${name}`);
      if (made.denied) throw refusal();
      made.held.set(name, text);
    },
    remove: async (name) => {
      made.calls.push(`remove ${name}`);
      if (made.denied) throw refusal();
      return made.held.delete(name);
    },
    read: async (name) => {
      made.calls.push(`read ${name}`);
      if (made.denied) throw refusal();
      return made.held.get(name) ?? null;
    },
  };
  return made;
}

/** The team's port on a made-up organization. Null org: nothing outside may be asked. */
export function teamPortWith(objects: TaggedObjects | null, org: MadeUpOrg | null = null, claudeTokens: OwnTokenSecrets | null = null): TeamPort {
  const outside = (what: string) => {
    if (org === null) throw new Error(`unexpected request to ${what}`);
    org.asked.push(what);
    return org;
  };
  return {
    objects,
    orgAccess: async () => {
      const made = outside("access");
      if (made.down) throw made.down;
      return made.access;
    },
    orgMembers: async () => {
      const made = outside("members");
      if (made.down) throw made.down;
      return made.members.map((one) => ({ ...one }));
    },
    membership: async (_installation, _org, login) => {
      const made = outside(`membership ${login}`);
      if (made.down) throw made.down;
      const found = made.members.find((one) => one.login.toLowerCase() === login.toLowerCase());
      return found ? { id: found.id, owner: found.owner } : null;
    },
    linearPeople: async (team) => {
      const made = outside(`linear ${team}`);
      if (made.linearDown) throw made.linearDown;
      return made.linear.map((one) => ({ ...one }));
    },
    claudeTokens,
  };
}
