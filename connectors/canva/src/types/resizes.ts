import type { CanvaJob, CanvaJobFailure, CanvaTrialInformation } from "./common"
import type { CanvaDesignSummary, CanvaDesignTypeInput } from "./designs"

export interface CanvaResizeInput {
  design_id: string
  /** Docs and emails cannot be resized, nor be the target of a resize. */
  design_type: CanvaDesignTypeInput
}

/** The resized copy, saved at the top of the user's projects. */
export interface CanvaResizeResult {
  design: CanvaDesignSummary
  trial_information?: CanvaTrialInformation
}

export type CanvaResizeErrorCode =
  | "thumbnail_generation_error"
  | "design_resize_error"
  | "create_design_error"
  | "trial_quota_exceeded"

export interface CanvaResizeJob extends CanvaJob {
  result?: CanvaResizeResult
  error?: CanvaJobFailure<CanvaResizeErrorCode>
}

export type CanvaCompletedResizeJob = CanvaResizeJob & {
  status: "success"
  result: CanvaResizeResult
}
