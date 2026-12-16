/**
 * Made-up data: Feature detail's The fix, explained. Between them the samples show each state the
 * card draws: ENG-911's backend half written; its web half and every other pull request with none
 * kept are started by the page's first read, as the server does, and written a little under a
 * minute later (the page's next read finds them); ENG-901's written before the latest commit;
 * ENG-902's could not be written, after a person's press; ENG-893's could not be written and is
 * tried once more by itself; ENG-896's waits for an agent slot (and every one waits while the
 * sample is paused). The files they name are the ones Files changed shows for each.
 */
import type { FeatureDetail, FeatureExplanations, FeatureRepoRow, FixExplanation, PullExplanation } from "../api/types";
import { sampleChanges } from "./files";

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
/** How long a sample explanation takes, from the ask: the page's next minute's read finds it written. */
const EXPLAIN_MS = 45_000;

const iso = (ms: number) => new Date(ms).toISOString();

type Written = Omit<FixExplanation, "headSha" | "at">;

/** ENG-911's backend half. */
const LIMITS_SERVER: Written = {
  summary: "Sign-in now stops a run of wrong passwords: after too many tries, the person is told how long to wait.",
  problem: "Anyone could try passwords against an account as fast as they liked. The picture puzzle after three failures was easy to get past.",
  now: [
    "Five wrong passwords for one account in 15 minutes pause sign-in for that account.",
    "Twenty failures from one address in 15 minutes pause that address, whatever account it tries.",
    "A paused sign-in is answered with how many seconds to wait.",
    "Email addresses are matched without regard to capitals or spaces.",
    "The picture puzzle is gone.",
  ],
  flow: "email and password → too many failures for this account or address? → wait → check the password → count a failure",
  files: [
    { path: "src/auth/signIn/routes.ts", note: "Checks both limits before the password, and answers with the wait." },
    { path: "src/auth/limits/window/slidingWindow.ts", note: "Counts failures in the last 15 minutes and works out the wait." },
    { path: "migrations/0042_sign_in_failures.sql", note: "Where failures are kept, by account and by address." },
    { path: "src/auth/accounts/lookup.ts", note: "Moved; finds an account by its email in lower case." },
    { path: "src/auth/legacyCaptcha.ts", note: "The picture puzzle, deleted." },
    { path: "src/auth/limits/window/slidingWindow.test.ts", note: "Replays a burst of failures, and checks the wait." },
    { path: "test/fixtures/sign-in-attempts.json", note: "420 failed attempts from one address for that test." },
    { path: "docs/api.md", note: "Says when sign-in answers 429." },
    { path: "docs/sign-in-limits.png", note: "A picture of the new checks." },
    { path: "pnpm-lock.yaml", note: "Adds the library that reads IP addresses." },
  ],
  check: [
    "Five wrong passwords, then the right one: the sixth try is refused even though it is right.",
    "People behind one office network share an address, so twenty failures there pause them all.",
  ],
};

/** ENG-911's web half. */
const LIMITS_WEB: Written = {
  summary: "The sign-in page tells a paused person how many minutes to wait, instead of a plain error.",
  problem: "When the server paused sign-in after too many tries, the page said Something went wrong.",
  now: [
    "A short notice says how many minutes are left, rounded up.",
    "Any other failure reads as before.",
    "The page's header moved, unchanged.",
  ],
  flow: "",
  files: [
    { path: "src/screens/sign-in/wait/WaitNotice.tsx", note: "The notice: how many minutes to wait." },
    { path: "src/api/auth.ts", note: "Reads the wait from the server's answer." },
    { path: "src/screens/sign-in/wait/minutes.ts", note: "Turns seconds into whole minutes, rounded up." },
    { path: "src/screens/sign-in/wait/WaitNotice.test.tsx", note: "Checks the notice for 61 seconds says 2 minutes." },
    { path: "src/screens/sign-in/header/SignInHeader.tsx", note: "Moved into its own folder, unchanged." },
  ],
  check: [
    "The minutes do not count down: they are as the server said at the last try.",
    "Reload the page during a wait: the notice is gone until the next try.",
  ],
};

/**
 * Any other sample pull request: its change is a switch turned on, and a test. Written in the
 * older shape (a paragraph on how it works, with code in backticks), as explanations kept before
 * 2026-12-11 are: the card still shows them, without the backticks.
 */
function plainly(detail: FeatureDetail, row: FeatureRepoRow): Written {
  const [change, test] = sampleChanges(detail.key, detail.title, row.repo).map((file) => file.path);
  const asked = `${detail.title[0]!.toLowerCase()}${detail.title.slice(1)}`;
  return {
    problem: `The ticket asks to ${asked}. The code for it was there, behind a switch that was off.`,
    fix: "The change turns the `enabled` switch on, and adds a test that holds it on. Nothing else changes.",
    files: [
      ...(change ? [{ path: change, note: "Turns the switch on." }] : []),
      ...(test ? [{ path: test, note: "Holds the switch on." }] : []),
    ],
    check: ["Look at the screen with the switch on: the test covers the switch, not what it shows."],
  };
}

function writtenFor(detail: FeatureDetail, row: FeatureRepoRow): Written {
  if (detail.key === "ENG-911") return row.repo === "web" ? LIMITS_WEB : LIMITS_SERVER;
  return plainly(detail, row);
}

/** The asks made in this tab, a click's or the page's own, by ticket and pull request: when. */
const asked = new Map<string, number>();

const keyOf = (detail: FeatureDetail, pull: { repo: string; number: number }) => `${detail.key}|${pull.repo}#${pull.number}`;

type Before = Pick<PullExplanation, "state" | "explanation" | "error" | "startedAt" | "waits" | "retryAt">;

/** Where one sample pull request's explanation stands, before any read or click. */
function before(detail: FeatureDetail, row: FeatureRepoRow, now: number): Before {
  const pull = row.pull!;
  const written = writtenFor(detail, row);
  switch (keyOf(detail, pull)) {
    case "ENG-911|example-org/backend#35":
      return {
        state: "ready",
        explanation: { headSha: pull.headSha, at: iso(now - 2 * HOUR), ...written },
        error: null,
        startedAt: iso(now - 2 * HOUR - 4 * MINUTE),
      };
    case "ENG-901|example-org/web#12":
      // Written from an older commit: a new one came since.
      return {
        state: "ready",
        explanation: { headSha: [...pull.headSha].reverse().join(""), at: iso(now - DAY - 2 * HOUR), ...written },
        error: null,
        startedAt: iso(now - DAY - 2 * HOUR - 3 * MINUTE),
      };
    case "ENG-902|example-org/backend#31":
      // A person's press that failed: it waits for a person.
      return { state: "failed", explanation: null, error: "Claude Code ran out of time before it finished.", startedAt: iso(now - 25 * MINUTE) };
    default:
      break;
  }
  // Two merged ones, by ticket: one tried by itself that failed, one waiting for a slot.
  if (detail.key === "ENG-893") {
    return {
      state: "failed",
      explanation: null,
      error: "The task stopped without an explanation.",
      startedAt: iso(now - 16 * MINUTE),
      retryAt: iso(now + 11 * MINUTE),
    };
  }
  if (detail.key === "ENG-896") return { state: "none", explanation: null, error: null, startedAt: null, waits: WAITS_BUSY };
  return { state: "none", explanation: null, error: null, startedAt: null };
}

const WAITS_BUSY = "Every agent slot is in use. Claude writes it when one is free.";
const WAITS_PAUSED = "Autopilot is paused. Claude writes it once Autopilot is resumed.";

function entryOf(detail: FeatureDetail, row: FeatureRepoRow, now: number): PullExplanation {
  const pull = row.pull!;
  const base = {
    repo: row.repo,
    pull: { repo: pull.repo, number: pull.number, url: pull.url, state: pull.state },
    headSha: pull.headSha,
  };
  const was = before(detail, row, now);
  const clicked = asked.get(keyOf(detail, pull));
  if (clicked === undefined) return { ...base, ...was };
  if (now - clicked < EXPLAIN_MS) {
    return { ...base, state: "explaining", explanation: was.explanation, error: null, startedAt: iso(clicked) };
  }
  const explanation = { headSha: pull.headSha, at: iso(clicked + EXPLAIN_MS), ...writtenFor(detail, row) };
  return { ...base, state: "ready", explanation, error: null, startedAt: iso(clicked) };
}

/**
 * The explanations of a sample ticket, as the page's read serves them. With `start`, as the
 * server's page read: each open or merged pull request with nothing kept starts being written,
 * unless the sample is paused.
 */
export function sampleExplanations(detail: FeatureDetail, now: number, how: { start?: boolean; paused?: boolean } = {}): FeatureExplanations {
  const rows = detail.repos.filter((row) => row.pull !== null);
  const pulls = rows.map((row) => {
    const entry = entryOf(detail, row, now);
    if (!how.start || entry.state !== "none" || entry.waits !== undefined || entry.pull.state === "closed") return entry;
    if (how.paused) return { ...entry, waits: WAITS_PAUSED };
    asked.set(keyOf(detail, row.pull!), now);
    return entryOf(detail, row, now);
  });
  return { key: detail.key, pulls, canExplain: true, generatedAt: iso(now) };
}

/**
 * POST /api/features/:key/explanations for a sample ticket: a person's press. Null when it has no
 * such pull request. Explain again (`again`) starts one for a pull request whose explanation is
 * current; a page from before that asks by itself (`byItself`) starts nothing.
 */
export function sampleExplain(
  detail: FeatureDetail,
  repo: string,
  number: number,
  now: number,
  { byItself = false, again = false }: { byItself?: boolean; again?: boolean } = {},
): PullExplanation | null {
  const row = detail.repos.find((each) => each.pull?.repo.toLowerCase() === repo.toLowerCase() && each.pull.number === number);
  if (!row) return null;
  const entry = entryOf(detail, row, now);
  const current = entry.state === "ready" && entry.explanation?.headSha === entry.headSha;
  if (byItself || entry.state === "explaining" || (current && !again)) return entry;
  asked.set(keyOf(detail, row.pull!), now);
  return entryOf(detail, row, now);
}
