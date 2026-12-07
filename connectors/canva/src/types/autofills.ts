import type { CanvaJob, CanvaJobFailure, CanvaTrialInformation } from "./common"
import type { CanvaDesignSummary } from "./designs"

export type CanvaDataTableImageMimeType =
  | "image/jpeg"
  | "image/heic"
  | "image/png"
  | "image/svg+xml"
  | "image/webp"
  | "image/tiff"

export type CanvaDataTableVideoMimeType =
  | "video/avi"
  | "video/x-msvideo"
  | "image/gif"
  | "video/x-m4v"
  | "video/x-matroska"
  | "video/quicktime"
  | "video/mp4"
  | "video/mpeg"
  | "video/webm"
  | "application/json"

/** Whether the app generated the media with AI. */
export type CanvaAiDisclosure = "app_generated" | "none"

export type CanvaDataTableMedia =
  | {
      type: "image_upload"
      url: string
      thumbnail_url: string
      mime_type: CanvaDataTableImageMimeType
      width?: number
      height?: number
      ai_disclosure: CanvaAiDisclosure
    }
  | {
      type: "video_upload"
      url: string
      thumbnail_image_url: string
      thumbnail_video_url?: string
      mime_type: CanvaDataTableVideoMimeType
      width?: number
      height?: number
      ai_disclosure: CanvaAiDisclosure
    }

export type CanvaDataTableCell =
  /** At most 10,000 characters. */
  | { type: "string"; value?: string }
  /** `formatting` is an Office Open XML number format. Autofill rejects formatted numbers. */
  | { type: "number"; value?: number; metadata?: { formatting?: string } }
  | { type: "boolean"; value?: boolean }
  /** Unix timestamp, in seconds. */
  | { type: "date"; value?: number }
  /** At most 20 items; an empty array for an empty cell. Autofill rejects media cells. */
  | { type: "media"; value: CanvaDataTableMedia[] }

export interface CanvaDataTableColumn {
  /** Shown as the column header. */
  name?: string
  type: "string" | "number" | "date" | "boolean" | "media" | "variant"
}

/** Every row holds the same number of cells, and `column_configs` has one entry per column. */
export interface CanvaDataTable {
  column_configs?: CanvaDataTableColumn[]
  rows: { cells: CanvaDataTableCell[] }[]
}

export type CanvaDatasetValue =
  | { type: "image"; asset_id: string }
  /** A video asset placed in an image field. */
  | { type: "video"; asset_id: string }
  | { type: "text"; text: string }
  /** At most 100 rows and 20 columns. Without `column_configs`, the first row holds headers. */
  | { type: "chart"; chart_data: CanvaDataTable }
  | { type: "sheet"; sheet_data: CanvaDataTable }

/** Values by field name. Canva skips names the design does not have. */
export type CanvaAutofillData = Record<string, CanvaDatasetValue>

export type CanvaAutofillInput =
  | {
      type: "create_from_brand_template"
      brand_template_id: string
      /** Defaults to the brand template's title. */
      title?: string
      data: CanvaAutofillData
    }
  | {
      type: "create_from_design"
      design_id: string
      /** Defaults to the source design's title. */
      title?: string
      data: CanvaAutofillData
    }
  /** Fills the design in place. */
  | { type: "update_design"; design_id: string; data: CanvaAutofillData }

export type CanvaAutofillResult =
  /** The new design is saved at the top of the user's projects. */
  | { type: "create_design"; design: CanvaDesignSummary; trial_information?: CanvaTrialInformation }
  | { type: "update_design"; design: CanvaDesignSummary }

export type CanvaAutofillErrorCode =
  | "autofill_error"
  | "thumbnail_generation_error"
  | "create_design_error"
  | "design_approval_error"
  | "trial_quota_exceeded"
  | "design_update_error"

export interface CanvaAutofillJob extends CanvaJob {
  result?: CanvaAutofillResult
  error?: CanvaJobFailure<CanvaAutofillErrorCode>
}

export type CanvaCompletedAutofillJob = CanvaAutofillJob & {
  status: "success"
  result: CanvaAutofillResult
}
