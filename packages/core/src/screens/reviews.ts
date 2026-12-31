import type { ActAsWhy } from "../github-person";

/**
 * Reviewers inside Autopilot (docs/how-it-works.md, "Reviewers"). A reviewer of a ticket is anyone
 * GitHub lists on one of its pull requests: asked to review (a person, or a member of an asked
 * team), or having reviewed it. Worked out from GitHub, never declared. A reviewer opens the
 * ticket's page and its runs' pages, and reads what its person reads; they review from there, in
 * their own name on GitHub. Steering stays with the ticket's person and admins.
 */

/** Who the caller is to a ticket, for its page: its person, a reviewer, an admin, or anyone else who may see it. */
export type TicketViewer = "owner" | "reviewer" | "admin" | "other";

/** What a review says, as Autopilot words it. */
export type ReviewWord = "approved" | "changes" | "commented" | "dismissed";

/** How a person reviews from Autopilot: a review on GitHub in their own name. */
export type ReviewEvent = "approve" | "changes" | "comment";

/** POST /api/features/:key/review */
export interface ReviewRequest {
  /** owner/name */
  repo: string;
  number: number;
  /** The head commit the page showed: one that moved since is refused. */
  sha: string;
  event: ReviewEvent;
  /** What the reviewer says. Required for "changes" and "comment". */
  text: string;
  /** For "changes": the key of the post to the ticket that starts its next run, so a send again does it once. */
  key?: string;
}

/** What a review from Autopilot did. */
export interface ReviewResult {
  /** The review is on GitHub. */
  reviewed: true;
  /**
   * For "changes": whether the ticket's next run was started with the reviewer's words. False
   * when it was not, with why in `agent`: GitHub does not let the reviewer write to the
   * repository (or did not say), or Linear or AWS could not be reached.
   */
  started?: boolean;
  /** Why the agent was not started, in plain words. Left out when it was, or for other reviews. */
  agent?: string;
}

/** What a review, or a request for one, was refused for: the 4xx's body, with the plain words in `error`. */
export interface ReviewRefused {
  /** In plain words, for the page to show as it is. */
  error: string;
  refused: true;
  /** Autopilot cannot act as the person on GitHub: why. */
  why?: ActAsWhy;
}

/** POST /api/features/:key/ask-review */
export interface AskReviewRequest {
  repo: string;
  number: number;
  /** Logins of the organization's members, not the asker's and not the author's. */
  people: string[];
}

/** One person who may be asked to review, from the organization's members. */
export interface Askable {
  login: string;
  avatarUrl: string | null;
}

/** One review, made in Autopilot or on GitHub, as the ticket's thread and its pull requests show it. */
export interface ReviewLine {
  login: string;
  state: ReviewWord;
  /** The first 12 characters of the commit it was given on. Null when GitHub did not say. */
  commit: string | null;
  /** It was given on the commit the pull request is at now. */
  current: boolean;
  /** ISO 8601 */
  at: string | null;
}

/** One open pull request of the ticket, as the page's Reviews card shows it to the caller. */
export interface PullReviewing {
  /** owner/name */
  repo: string;
  number: number;
  url: string;
  /** The head commit the page shows: a review names it. */
  headSha: string;
  /** Who opened it, by login. Null when GitHub did not say. */
  author: string | null;
  /** Who is asked to review it now: logins, and teams by name. */
  asked: string[];
  /** Each person's newest review, newest first. */
  reviews: ReviewLine[];
  /**
   * The caller may review it here: Approve, Request changes, Comment. Not the ticket's person,
   * and not whoever opened it.
   */
  canReview: boolean;
  /** Why not, in a few words, when the caller is a reviewer who may not. Null otherwise. */
  cannot: string | null;
  /** The caller's own newest review, as `reviews` has it. Null when they gave none. */
  yours: ReviewLine | null;
  /**
   * The caller's Request changes starts the agent: GitHub lets them write to the repository
   * (admin, maintain or write). False when it does not, or did not say: their review still goes
   * to GitHub, and the ticket's person decides on it. Read again when they press.
   */
  changesStart: boolean;
  /** The ticket's person or an admin may ask people to review it. */
  canAsk: boolean;
}

/** GET /api/features/:key/reviewing: who the caller is to the ticket, and its open pull requests' reviews. */
export interface FeatureReviewing {
  key: string;
  viewer: TicketViewer;
  /** The ticket's person, by login. Null when it is nobody's. */
  owner: string | null;
  pulls: PullReviewing[];
  /**
   * Whether Autopilot can act as the caller on GitHub now: "ok", or why not. A review and a
   * request for one go out in the caller's own name, never the App's.
   */
  actAs: "ok" | ActAsWhy;
  /** Who may be asked, for Ask for review: the organization's members, without the caller. Empty for a reviewer. */
  askable: Askable[];
  /** ISO 8601 */
  generatedAt: string;
}

/** The marks a list puts on a row the person reviews, not theirs. */
export interface ReviewMark {
  /** The person reviews this ticket or pull request: it is in their list as a review. */
  reviewing?: true;
}

/** The words a reviewer's refusal and a review's outcomes use. */
export const REVIEW_WORDS = {
  moved: "It changed since this page read it.",
  owner: "This is your ticket: someone else reviews it.",
  author: "You opened this pull request: someone else reviews it.",
  closed: "It is not open any more.",
  notOne: "It is not one of this ticket's pull requests.",
  needsText: "Write between 1 and 4,000 characters.",
  noAccess: "GitHub does not let you review in this repository.",
  /** Request changes from someone GitHub does not let write to the repository: the review lands, nothing starts. */
  writersOnly: "The agent takes changes from people who can write to this repository: the ticket's person decides on yours.",
  /** The same, when GitHub did not say whether they can write. */
  writeUnknown: "GitHub did not say whether you can write to this repository, so the agent did not start: the ticket's person decides on yours.",
} as const;

/** How a review's state reads in a sentence: "qa-tester approved", "backend-dev asked for changes". */
export function reviewSentence(login: string, state: ReviewWord): string {
  if (state === "approved") return `${login} approved`;
  if (state === "changes") return `${login} asked for changes`;
  if (state === "dismissed") return `${login}'s review was dismissed`;
  return `${login} commented`;
}
