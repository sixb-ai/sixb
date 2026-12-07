import type { CanvaFileBody, CanvaJob, CanvaJobFailure } from "./common"
import type { CanvaDesignSummary } from "./designs"

export interface CanvaDesignImportInput {
  /** Canva keeps at most 50 characters. */
  title: string
  /** Canva detects the type when it is left out. */
  mime_type?: string
  /** A PDF, an Office, iWork or OpenOffice document, or an Illustrator, Photoshop or Affinity file. */
  file: CanvaFileBody
}

export interface CanvaUrlImportInput {
  /** 1 to 255 characters. */
  title: string
  /** A publicly reachable URL. */
  url: string
  /** Canva detects the type when it is left out. */
  mime_type?: string
}

export type CanvaDesignImportErrorCode =
  | "design_creation_throttled"
  | "design_import_throttled"
  | "duplicate_import"
  | "internal_error"
  | "invalid_file"
  | "fetch_failed"

/** Usually one design; a file with many pages or assets is split into several. */
export interface CanvaDesignImportResult {
  designs: CanvaDesignSummary[]
}

export interface CanvaDesignImportJob extends CanvaJob {
  result?: CanvaDesignImportResult
  error?: CanvaJobFailure<CanvaDesignImportErrorCode>
}

export type CanvaCompletedDesignImportJob = CanvaDesignImportJob & {
  status: "success"
  result: CanvaDesignImportResult
}

export interface CanvaImageToDesignImportInput {
  /** A raster image asset of the user. Vector formats and videos are not accepted. */
  image: { asset_id: string }
  /** 1 to 255 characters. Canva names the design when it is left out. */
  title?: string
}

export type CanvaImageToDesignImportErrorCode =
  | "bad_input"
  | "moderation_error"
  | "quota_exceeded"
  | "design_creation_throttled"
  | "internal_error"

export interface CanvaImageToDesignImportResult {
  design: CanvaDesignSummary
}

export interface CanvaImageToDesignImportJob extends CanvaJob {
  result?: CanvaImageToDesignImportResult
  error?: CanvaJobFailure<CanvaImageToDesignImportErrorCode>
}

export type CanvaCompletedImageToDesignImportJob = CanvaImageToDesignImportJob & {
  status: "success"
  result: CanvaImageToDesignImportResult
}
