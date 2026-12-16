import { CONFLICTS_CLAUDE } from "@autopilot/core/screens";
import { useCallback, useEffect, useRef, useState } from "react";
import { ApiError, apiGet, apiPost } from "../../api/client";
import { failureWords, useResource, useResourceCache } from "../../api/resource";
import type {
  ConflictFix,
  ConflictMerge,
  ConflictsClaude,
  FeatureConflicts,
  FeatureDetail,
  FeatureMergeResult,
  FixConflictsAnswer,
  PullConflict,
} from "../../api/types";
import { featureKey } from "../development/api";
import { shortName } from "../development/labels";

/**
 * Feature detail's merge conflicts: the calls, what the page shows of each pull request, and
 * the state the card and the page's Merge share. The card itself is ConflictCard.tsx.
 */

/** How often the page asks again while a fix, or the merge after it, is under way. */
export const CONFLICTS_POLL_MS = 5_000;
/** How often otherwise: a pull request can come to conflict whenever its base branch moves. */
export const CONFLICTS_REFRESH_MS = 60_000;
/** The longest what a click was answered stands in for what the server says of the pull request. */
export const CONFLICTS_HOLD_MS = 15_000;

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null;

const FIX_STATES: readonly unknown[] = ["fixing", "fixed", "failed"];
const MERGE_STATES: readonly unknown[] = ["waiting", "merged", "stopped"];

const isFix = (fix: unknown): fix is ConflictFix =>
  isRecord(fix) &&
  FIX_STATES.includes(fix.state) &&
  typeof fix.fromSha === "string" &&
  typeof fix.startedAt === "string" &&
  (fix.merge === null || fix.merge === undefined || (isRecord(fix.merge) && MERGE_STATES.includes(fix.merge.state))) &&
  (fix.result === null ||
    fix.result === undefined ||
    (isRecord(fix.result) && typeof fix.result.headSha === "string" && Array.isArray(fix.result.files) && Array.isArray(fix.result.checks)));

const isPullConflict = (body: unknown): body is PullConflict =>
  isRecord(body) &&
  isRecord(body.pull) &&
  typeof body.pull.repo === "string" &&
  typeof body.pull.number === "number" &&
  typeof body.headSha === "string" &&
  (body.conflicting === null || typeof body.conflicting === "boolean") &&
  (body.fix === null || isFix(body.fix));

const isFeatureConflicts = (body: unknown): body is FeatureConflicts =>
  isRecord(body) && typeof body.key === "string" && Array.isArray(body.pulls) && body.pulls.every(isPullConflict) && typeof body.generatedAt === "string";

/** The key the ticket's conflicts are kept under. */
export const conflictsKey = (key: string) => `${featureKey(key)}/conflicts`;

/**
 * Where each of a ticket's pull requests stands with its base branch. Null when the server has
 * nothing to say of it (a server from before this, or a ticket it does not know): the page then
 * shows no card, and a conflict is still found when Merge is pressed.
 */
export function getFeatureConflicts(key: string, signal?: AbortSignal): Promise<FeatureConflicts | null> {
  return apiGet(conflictsKey(key), isFeatureConflicts, signal).catch((cause: unknown) => {
    if (cause instanceof ApiError && cause.status === 404) return null;
    throw cause;
  });
}

const FIX_REFUSED: Readonly<Record<string, string>> = {
  "no such ticket": "Linear has no such ticket in the team.",
  "the ticket has no such pull request": "The ticket no longer has this pull request. Refresh to see its pull requests.",
  "name a pull request": "That pull request could not be named. Refresh and try again.",
  "pick a model and an effort from the list": "Pick a model and an effort from the list.",
  "Autopilot has no bucket to keep a fix in yet": "Autopilot has nowhere to keep a fix yet.",
};

/** Asks Claude to fix one pull request's conflicts, and stop there. A fix under way is joined. */
export function fixConflicts(
  key: string,
  pull: { repo: string; number: number; sha: string },
  claude: ConflictsClaude,
): Promise<FixConflictsAnswer> {
  return apiPost(
    conflictsKey(key),
    { ...pull, model: claude.model, effort: claude.effort },
    (body): body is FixConflictsAnswer =>
      isRecord(body) && (body.refused === null || typeof body.refused === "string") && isPullConflict(body),
    FIX_REFUSED,
  );
}

export const pullKey = (pull: { repo: string; number: number }) => `${pull.repo}#${pull.number}`.toLowerCase();
export const pullName = (pull: { repo: string; number: number }) => `${shortName(pull.repo)} #${pull.number}`;

/**
 * What the card shows of one pull request.
 * - `conflict`: it conflicts, and nothing is being done about it. `last` is why the merge after
 *   an earlier fix stopped, when one did.
 * - `fix`: a fix asked for alone, at work, done or failed.
 * - `merge`: Merge was pressed on it: the fix, then the merge, as steps.
 */
export type ConflictView =
  | { kind: "none" }
  | { kind: "conflict"; last: string | null }
  | { kind: "fix"; fix: ConflictFix }
  | { kind: "merge"; fix: ConflictFix; merge: ConflictMerge };

const NONE: ConflictView = { kind: "none" };

/**
 * The card speaks of open pull requests. Of one that is merged or closed there is no conflict
 * left to fix and no fix to look at before a merge, whatever its fix was doing: nothing is
 * said. The one thing still shown is the last step of a merge that followed a fix by itself,
 * until the page has the pull request as merged (see `useConflicts`).
 *
 * On an open one, a fix is shown while it is at work, and after for as long as it is of the
 * pull request as it stands: the fix's commit is its head (or GitHub does not show that yet).
 * One that failed is shown while the pull request is still at the commit it was asked on. New
 * commits since put it out of view, and a conflict then shows as one nobody has touched.
 */
export function viewOf(pull: PullConflict): ConflictView {
  const { fix } = pull;
  const shows = (shown: ConflictFix): ConflictView => (shown.merge ? { kind: "merge", fix: shown, merge: shown.merge } : { kind: "fix", fix: shown });
  if (pull.pull.state !== "open") {
    return pull.pull.state === "merged" && fix?.state === "fixed" && fix.merge?.state === "merged" ? shows(fix) : NONE;
  }
  if (fix !== null) {
    if (fix.state === "fixing") return shows(fix);
    if (fix.state === "fixed") {
      const current = fix.fromSha === pull.headSha || fix.result?.headSha === pull.headSha;
      if (current && pull.conflicting !== true) return shows(fix);
    }
    if (fix.state === "failed" && fix.fromSha === pull.headSha) return shows(fix);
  }
  if (pull.conflicting === true) {
    const stopped = fix?.merge?.state === "stopped" && fix.result?.headSha === pull.headSha ? fix.merge.note : null;
    return { kind: "conflict", last: stopped };
  }
  return NONE;
}

/** A fix is at work, or the merge after it waits: the page asks again every few seconds. */
const underWay = (view: ConflictView) =>
  (view.kind === "fix" && view.fix.state === "fixing") ||
  (view.kind === "merge" && (view.fix.state === "fixing" || (view.fix.state === "fixed" && view.merge.state === "waiting")));

/**
 * What a Merge press that met a conflict did, in the page's words: "Merged api #12.
 * Merge conflict detected in site #7. Autopilot fixes it first, then merges once the fix's
 * checks have passed." Null when it met none. It says what the press set going, not how far that
 * has come: the card shows that, and these words stay on the page until they are dismissed.
 */
export function fixingWords(result: FeatureMergeResult, joined: ReadonlySet<string> = new Set()): string | null {
  const fixing = result.fixing ?? [];
  if (fixing.length === 0) return null;
  const merged = result.merged.length === 0 ? "" : `Merged ${result.merged.map(pullName).join(" and ")}. `;
  // A fix already at work when Merge was pressed: the merge follows it.
  const after = fixing.filter((pull) => joined.has(pullKey(pull)));
  const fresh = fixing.filter((pull) => !joined.has(pullKey(pull)));
  const one = fresh.length === 1;
  const started =
    fresh.length === 0
      ? ""
      : `Merge conflict detected in ${fresh.map(pullName).join(" and ")}. Autopilot fixes ${one ? "it" : "them"} first, then merges once ${
          one ? "the fix's" : "the fixes'"
        } checks have passed.`;
  const follows =
    after.length === 0
      ? ""
      : `Autopilot merges ${after.map(pullName).join(" and ")} by itself once Claude has fixed the conflicts and the checks on the fix's commit have passed.`;
  return `${merged}${[started, follows].filter(Boolean).join(" ")}`;
}

export interface Conflicts {
  /** Each pull request as it stands, with what a press here was answered laid over. Empty until read. */
  pulls: PullConflict[];
  /** What the card shows of each of `pulls`, in the same order: nothing of one the page has as merged or closed. */
  views: ConflictView[];
  /** False when the server has nowhere to keep a fix. */
  canFix: boolean;
  /** The model and effort a fix started from this page runs on. */
  pick: ConflictsClaude;
  setPick(next: ConflictsClaude): void;
  /** The pick to send with a Merge press: only while the page shows a conflict to pick for. */
  mergePick: ConflictsClaude | undefined;
  /** What a merge is doing about a conflict now, to show in the Merge button's place. Null: the button. */
  now: string | null;
  /**
   * What to say once a merge this page showed under way has happened, as a press that merges
   * says it: "Merged backend #12." Null until one has. The card goes then, so the page says it.
   */
  landed: string | null;
  /** For the merge's confirm: the pull requests whose conflicts a Merge press fixes first. */
  fixFirst: PullConflict[];
  /** For the merge's confirm: the pull requests whose conflicts a fix asked for alone is fixing now. A Merge press joins it. */
  joins: PullConflict[];
  /** The pull requests a click here is on its way to the server for. */
  asking: ReadonlySet<string>;
  /** Why the last click started nothing, by pull request. */
  refused: Readonly<Record<string, string>>;
  /** Fixes one pull request's conflicts, and stops there. */
  fixOnly(pull: PullConflict): void;
  /** Tells what a Merge press answered: a fix it started shows at once. */
  pressed(result: FeatureMergeResult): void;
}

const without = (record: Readonly<Record<string, string>>, key: string) =>
  Object.fromEntries(Object.entries(record).filter(([name]) => name !== key));

/** Which fix a pull request has, as far as telling one from the next goes: when it started, and whether a merge follows it. */
const fixMark = (pull: PullConflict | undefined) => `${pull?.fix?.startedAt ?? ""}|${pull?.fix?.merge ? "merge" : ""}`;

/**
 * What a click here was answered, for one pull request. It is shown in place of what the server
 * says of the pull request until the server shows another fix than the one known before the
 * click: a read that was on its way during the click still tells of before it. It gives way
 * after a few seconds whatever the server says.
 */
interface Posted {
  at: number;
  /** The fix the page knew of before the click (fixMark). */
  before: string;
  shown: PullConflict;
}

const stands = (mine: Posted | undefined, entry: PullConflict): mine is Posted =>
  mine !== undefined && Date.now() - mine.at < CONFLICTS_HOLD_MS && fixMark(entry) === mine.before;

/**
 * What a read says has ended for a pull request: the pull request itself (merged or closed), a
 * fix, the merge after it. Each is named by the fix it belongs to, so a later fix is another.
 */
const endedOf = (pull: PullConflict): string[] => {
  const key = pullKey(pull.pull);
  const { fix } = pull;
  return [
    ...(pull.pull.state === "open" ? [] : [`${key}:${pull.pull.state}`]),
    ...(fix && fix.state !== "fixing" ? [`${key}:fix:${fix.startedAt}:${fix.state}`] : []),
    ...(fix?.merge && fix.merge.state !== "waiting" ? [`${key}:merge:${fix.startedAt}:${fix.merge.state}`] : []),
  ];
};

/**
 * The ticket's conflicts, read with the page and every few seconds while a fix or its merge is
 * under way. `pressing`: a Merge press is on its way to the server.
 *
 * It refreshes the page as every action does (api/resource.tsx). A press here (Fix conflicts
 * only, Merge) has everything on screen read again the moment the server answers it, these
 * conflicts too. A fix that ends, and the merge after it, happen later with nobody pressing
 * anything: when a read here shows one, the rest of the screen reads again, so the ticket, its
 * files and the top bar's count follow the card's steps without a reload.
 *
 * The page's own word on a pull request comes first. One it has as merged or closed has nothing
 * said of it here, at once and for good: what was read of its conflicts or its fix is from
 * before, and may be a minute old. When the page sees a pull request merged, closed, opened
 * again or at another commit, the conflicts are read again. With none open, nothing is read.
 */
export function useConflicts(detail: FeatureDetail, pressing: boolean): Conflicts {
  const cache = useResourceCache();
  const rows = detail.repos.flatMap((row) => (row.pull ? [row.pull] : []));
  // Each pull request as the page has it: its head commit, and whether it is open.
  const stand = rows.map((pull) => `${pull.headSha}:${pull.state}`).join(",");
  const closed = new Set(rows.filter((pull) => pull.state !== "open").map(pullKey));
  const [every, setEvery] = useState(CONFLICTS_REFRESH_MS);
  const resource = useResource(closed.size === rows.length ? null : conflictsKey(detail.key), (signal) => getFeatureConflicts(detail.key, signal), {
    refreshMs: every,
  });
  const { reload } = resource;
  const [pick, setPick] = useState<ConflictsClaude>({ ...CONFLICTS_CLAUDE });
  // What the server answered a click, shown until a read tells of the fix it started.
  const [posted, setPosted] = useState<Readonly<Record<string, Posted>>>({});
  const [asking, setAsking] = useState<ReadonlySet<string>>(new Set());
  const [refused, setRefused] = useState<Readonly<Record<string, string>>>({});

  const read = resource.data?.pulls ?? [];
  const pulls = read.map((entry) => {
    const mine = posted[pullKey(entry.pull)];
    return stands(mine, entry) ? mine.shown : entry;
  });
  const views = pulls.map((pull) => (closed.has(pullKey(pull.pull)) ? NONE : viewOf(pull)));
  const busy = views.some(underWay);
  useEffect(() => setEvery(busy ? CONFLICTS_POLL_MS : CONFLICTS_REFRESH_MS), [busy]);

  // A merge that follows a fix happens with nobody pressing anything, and its steps give way
  // once the page has the pull request as merged. So the page is told, once, that it happened:
  // of each pull request whose merge was seen under way here and that is merged now, by the
  // page's own word or by what was read here. One that stopped or was closed is let go.
  const going = JSON.stringify(
    pulls.flatMap((pull, index) => {
      const view = views[index]!;
      return view.kind === "merge" && underWay(view) ? [[pullKey(pull.pull), pullName(pull.pull)]] : [];
    }),
  );
  const mergedNow = [
    ...rows.filter((pull) => pull.state === "merged").map(pullKey),
    ...read.filter((entry) => entry.pull.state === "merged" || entry.fix?.merge?.state === "merged").map((entry) => pullKey(entry.pull)),
  ].join(",");
  const awaited = useRef(new Map<string, string>());
  const [landed, setLanded] = useState<string | null>(null);
  useEffect(() => {
    const under = new Map(JSON.parse(going) as [string, string][]);
    const merged = new Set(mergedNow.split(","));
    const names: string[] = [];
    for (const [key, name] of [...awaited.current]) {
      if (merged.has(key)) names.push(name);
      if (!under.has(key)) awaited.current.delete(key);
    }
    for (const [key, name] of under) awaited.current.set(key, name);
    if (names.length > 0) setLanded(`Merged ${names.join(" and ")}.`);
  }, [going, mergedNow]);

  // New commits on a pull request, or one merged, closed or opened again: what was read is of before.
  const [readWith, setReadWith] = useState(stand);
  useEffect(() => {
    if (readWith === stand) return;
    setReadWith(stand);
    reload();
  }, [readWith, stand, reload]);

  // A fix or a merge that ended changed the pull request: the rest of the screen reads again.
  // What was just read here is from after it, and stands.
  const ended = resource.data === null ? null : read.flatMap(endedOf).join("|");
  const was = useRef<string | null>(null);
  const ticket = detail.key;
  useEffect(() => {
    const before = was.current;
    was.current = ended;
    if (before === null || ended === null) return;
    const known = new Set(before.split("|"));
    if (ended.split("|").some((mark) => mark !== "" && !known.has(mark))) cache?.changed(conflictsKey(ticket));
  }, [ended, cache, ticket]);

  // A press's answer has everything on screen read again, these conflicts too. Shown with no
  // reader around it, this reads again by itself.
  const reread = useCallback(() => {
    if (cache === null) reload();
  }, [cache, reload]);

  const conflicted = pulls.filter((pull, index) => views[index]!.kind === "conflict" && pull.blocked === null);
  const failed = pulls.filter((_pull, index) => {
    const view = views[index]!;
    return (view.kind === "fix" || view.kind === "merge") && view.fix.state === "failed";
  });
  const canFix = resource.data?.canFix === true;
  const picking = canFix && (conflicted.length > 0 || failed.length > 0);

  const joins = pulls.filter((_pull, index) => {
    const view = views[index]!;
    return view.kind === "fix" && view.fix.state === "fixing";
  });

  const merging = views.find((view) => view.kind === "merge" && underWay(view));
  const now =
    merging !== undefined && merging.kind === "merge"
      ? merging.fix.state === "fixing"
        ? "Fixing conflicts"
        : "Merging"
      : pressing && (picking || joins.length > 0)
        ? "Working on the merge"
        : null;

  const fixFirst = canFix ? [...conflicted, ...failed] : [];

  const fixOnly = useCallback(
    (pull: PullConflict) => {
      const key = pullKey(pull.pull);
      const known = fixMark(pull);
      setAsking((before) => new Set(before).add(key));
      setRefused((before) => without(before, key));
      fixConflicts(detail.key, { repo: pull.pull.repo, number: pull.pull.number, sha: pull.headSha }, pick)
        .then(
          ({ refused: why, ...shown }) => {
            setPosted((before) => ({ ...before, [key]: { at: Date.now(), before: known, shown } }));
            if (why !== null) setRefused((before) => ({ ...before, [key]: why }));
          },
          (cause: unknown) => setRefused((before) => ({ ...before, [key]: failureWords(cause) })),
        )
        .finally(() => {
          setAsking((before) => {
            const next = new Set(before);
            next.delete(key);
            return next;
          });
          reread();
        });
    },
    [detail.key, pick, reread],
  );

  const pressed = useCallback(
    (result: FeatureMergeResult) => {
      const fixing = result.fixing ?? [];
      if (fixing.length === 0) return;
      const at = Date.now();
      // Until the next read says where it stands: the fix is at work, and the merge waits on it.
      setPosted((before) => {
        const next = { ...before };
        for (const named of fixing) {
          const key = pullKey(named);
          const entry = pulls.find((pull) => pullKey(pull.pull) === key);
          if (!entry) continue;
          const waits = { state: "waiting" as const, note: null, at: null };
          // A fix already at work is the one the merge now follows.
          const fix: ConflictFix =
            entry.fix?.state === "fixing"
              ? { ...entry.fix, merge: waits }
              : {
                  state: "fixing",
                  by: "",
                  model: pick.model,
                  effort: pick.effort,
                  startedAt: new Date(at).toISOString(),
                  endedAt: null,
                  log: null,
                  fromSha: entry.headSha,
                  result: null,
                  error: null,
                  merge: waits,
                };
          next[key] = { at, before: fixMark(entry), shown: { ...entry, conflicting: true, fix } };
        }
        return next;
      });
      setRefused({});
      reread();
    },
    [pulls, pick, reread],
  );

  return { pulls, views, canFix, pick, setPick, mergePick: picking ? pick : undefined, now, landed, fixFirst, joins, asking, refused, fixOnly, pressed };
}
