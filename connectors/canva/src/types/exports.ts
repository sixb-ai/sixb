import type { CanvaJob, CanvaJobFailure } from "./common"

/** `pro` fails with `license_required` when the design uses premium elements the user lacks. */
export type CanvaExportQuality = "regular" | "pro"

/** The video keeps the design's aspect ratio; the value sets how many pixels to target. */
export type CanvaMp4ExportQuality =
  | "horizontal_480p"
  | "horizontal_720p"
  | "horizontal_1080p"
  | "horizontal_4k"
  | "vertical_480p"
  | "vertical_720p"
  | "vertical_1080p"
  | "vertical_4k"

/**
 * `pages` holds page numbers starting at 1; left out, every page is exported. Images take a
 * `height` and `width` of 40 to 25,000 pixels and default to the design's own size.
 */
export type CanvaExportFormat =
  | {
      type: "pdf"
      export_quality?: CanvaExportQuality
      /** Canva Docs only. */
      size?: "a4" | "a3" | "letter" | "legal"
      pages?: number[]
    }
  | {
      type: "jpg"
      export_quality?: CanvaExportQuality
      /** Compression quality, 1 to 100. */
      quality: number
      height?: number
      width?: number
      pages?: number[]
    }
  | {
      type: "png"
      export_quality?: CanvaExportQuality
      height?: number
      width?: number
      /** Defaults to true. Lossy compression needs a paid Canva plan. */
      lossless?: boolean
      /** Needs a paid Canva plan. */
      transparent_background?: boolean
      /** Merges the pages of a multi-page design into one image. */
      as_single_image?: boolean
      pages?: number[]
    }
  | { type: "pptx"; pages?: number[] }
  | {
      type: "gif"
      export_quality?: CanvaExportQuality
      height?: number
      width?: number
      pages?: number[]
    }
  | {
      type: "mp4"
      export_quality?: CanvaExportQuality
      quality: CanvaMp4ExportQuality
      pages?: number[]
    }
  /** Email designs. One page at most; the first one by default. */
  | { type: "html_bundle"; pages?: number[] }
  /** Email designs. One page at most; the first one by default. */
  | { type: "html_standalone"; pages?: number[] }
  /** Designs holding tabular data, such as Canva Sheets. */
  | { type: "csv"; pages?: number[] }

export interface CanvaCreateExportInput {
  design_id: string
  format: CanvaExportFormat
}

export type CanvaExportErrorCode = "license_required" | "approval_required" | "internal_failure"

export interface CanvaExportJob extends CanvaJob {
  /**
   * Download links, in page order and valid for 24 hours. A multi-page design exported to an image
   * format has one link per page.
   */
  urls?: string[]
  error?: CanvaJobFailure<CanvaExportErrorCode>
}

export type CanvaCompletedExportJob = CanvaExportJob & { status: "success"; urls: string[] }
