import { apiGet, apiPost, ApiError } from "../../api/client";
import type { AskReviewRequest, FeatureReviewing, ReviewRequest, ReviewResult } from "../../api/types";
import { featureKey } from "../development/api";

/**
 * The Reviews card's calls (docs/how-it-works.md, "Reviewers"): who the person is to the ticket,
 * each open pull request's reviews, a review in their own name on GitHub, and a request for one.
 * The server words each refusal itself, plainly (GitHub's own words where GitHub refused): the
 * card shows them as they are.
 */

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null;

export const reviewingKey = (key: string) => `${featureKey(key)}/reviewing`;

const isReviewing = (body: unknown): body is FeatureReviewing =>
  isRecord(body) &&
  typeof body.key === "string" &&
  typeof body.viewer === "string" &&
  Array.isArray(body.pulls) &&
  body.pulls.every((pull: unknown) => isRecord(pull) && typeof pull.repo === "string" && typeof pull.headSha === "string" && Array.isArray(pull.reviews)) &&
  Array.isArray(body.askable) &&
  typeof body.generatedAt === "string";

/** Who the person is to the ticket, and its open pull requests' reviews. */
export function getReviewing(key: string, signal?: AbortSignal): Promise<FeatureReviewing> {
  return apiGet(reviewingKey(key), isReviewing, signal);
}

/** A refusal the server worded for the person: its words, as they are. */
function plainly(cause: unknown): never {
  if (cause instanceof ApiError && cause.said !== null && cause.status !== null && cause.status >= 400 && cause.status < 500) {
    throw new ApiError(cause.said, cause.status, cause.said);
  }
  throw cause;
}

const isReviewed = (body: unknown): body is ReviewResult => isRecord(body) && body.reviewed === true;

/** Approve, Request changes or Comment: a review on GitHub in the person's own name, on the commit the page showed. */
export function sendReview(key: string, review: ReviewRequest): Promise<ReviewResult> {
  return apiPost(`${featureKey(key)}/review`, review, isReviewed).catch(plainly);
}

const isAsked = (body: unknown): body is { asked: string[] } => isRecord(body) && Array.isArray(body.asked);

/** Asks members of the organization to review one pull request, in the person's own name on GitHub. */
export function askForReview(key: string, ask: AskReviewRequest): Promise<{ asked: string[] }> {
  return apiPost(`${featureKey(key)}/ask-review`, ask, isAsked).catch(plainly);
}
