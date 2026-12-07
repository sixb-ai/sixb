import type {
  CanvaOwnership,
  CanvaRequestOptions,
  CanvaSortBy,
  CanvaTeamUserSummary,
  CanvaThumbnail,
} from "./common"

/** The list may grow; `unknown` stands for types Canva has not named yet. */
export type CanvaDesignTypeName =
  | "doc"
  | "email"
  | "presentation"
  | "sheet"
  | "whiteboard"
  | "custom"
  | "unknown"

export type CanvaPresetDesignTypeName = "doc" | "email" | "presentation" | "whiteboard"

/**
 * A custom size takes 40 to 8000 pixels on each side, and at most 25,000,000 square pixels in all.
 */
export type CanvaDesignTypeInput =
  | { type: "preset"; name: CanvaPresetDesignTypeName }
  | { type: "custom"; width: number; height: number }

/** Temporary links, valid for 30 days and only for the user the connection acts for. */
export interface CanvaDesignLinks {
  edit_url: string
  view_url: string
}

export interface CanvaDesign {
  id: string
  title?: string
  owner: CanvaTeamUserSummary
  thumbnail?: CanvaThumbnail
  urls: CanvaDesignLinks
  /** Unix timestamp, in seconds. */
  created_at: number
  /** Unix timestamp, in seconds. */
  updated_at: number
  /** Absent for designs without pages, such as Canva Docs. */
  page_count?: number
  design_types: CanvaDesignTypeName[]
}

/** The design as other resources return it: jobs, folder items and reviews. */
export interface CanvaDesignSummary {
  id: string
  title?: string
  url?: string
  thumbnail?: CanvaThumbnail
  urls: CanvaDesignLinks
  /** Unix timestamp, in seconds. */
  created_at: number
  /** Unix timestamp, in seconds. */
  updated_at: number
  page_count?: number
}

export interface CanvaListDesignsOptions extends CanvaRequestOptions {
  /** Search terms, at most 255 characters. */
  query?: string
  continuation?: string
  ownership?: CanvaOwnership
  sort_by?: CanvaSortBy
  /** 1 to 100. Canva returns 25 by default. */
  limit?: number
}

export type CanvaCreateDesignInput =
  /** A blank design of a given type, or one holding an image asset. Give at least one of the two. */
  | {
      type: "type_and_asset"
      design_type?: CanvaDesignTypeInput
      asset_id?: string
      title?: string
    }
  /** A copy of a design. Preview: Canva may change it without notice. */
  | { type: "design"; design_id: string; page_numbers?: number[] }
  /** A copy of a brand template. Preview: Canva may change it without notice. */
  | { type: "brand_template"; brand_template_id: string; page_numbers?: number[] }

export interface CanvaListDesignPagesOptions extends CanvaRequestOptions {
  /** Number of the first page to return, starting at 1. At most 500. */
  offset?: number
  /** 1 to 200. Canva returns 50 by default. */
  limit?: number
}

export interface CanvaDesignPage {
  /** Absent for designs whose pages carry no id. */
  id?: string
  /** Starts at 1. */
  page_number: number
  /** Absent for unbounded pages, such as whiteboards and docs. */
  dimensions?: { width: number; height: number }
  thumbnail?: CanvaThumbnail
  design_type: CanvaDesignTypeName
}

export type CanvaExportFormatType =
  | "pdf"
  | "jpg"
  | "png"
  | "svg"
  | "pptx"
  | "gif"
  | "mp4"
  | "html_bundle"
  | "html_standalone"
  | "csv"

/**
 * The formats a design exports to. A format lists `page_numbers` only when some pages do not
 * support it; a format that is absent is not available.
 */
export type CanvaExportFormatOptions = Partial<
  Record<CanvaExportFormatType, { page_numbers?: number[] }>
>

export interface CanvaDataField {
  type: "image" | "text" | "chart" | "sheet"
}

/** The autofill fields of a design or brand template, by field name. */
export type CanvaDataset = Record<string, CanvaDataField>
