import type { CanvaRequestOptions } from "./common"
import type { CanvaDesignSummary } from "./designs"

export type CanvaReviewStatus = "needs_review" | "approved" | "requested_changes"

/** One reviewer's assessment of a design, in Canva's own approval flow. */
export interface CanvaDesignReview {
  design: CanvaDesignSummary
  status: CanvaReviewStatus
  team_id: string
  /** Unix timestamp, in seconds. */
  requested_at?: number
  requested_message?: string
  /** Unix timestamp, in seconds. */
  due_at?: number
  /** Unix timestamp, in seconds. */
  updated_at?: number
}

export interface CanvaListReviewsOptions extends CanvaRequestOptions {
  /** The only status Canva lists today, and the default. */
  status?: "needs_review"
  sort_by?: "created_ascending" | "created_descending" | "due_at_ascending" | "due_at_descending"
  continuation?: string
  /** 1 to 25. Canva returns 25 by default. */
  limit?: number
}

export interface CanvaUpdateReviewInput {
  review_decision: "approve" | "request_changes"
  /** Feedback for the author, at most 1500 characters. */
  review_note?: string
}
