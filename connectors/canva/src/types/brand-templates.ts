import type { CanvaOwnership, CanvaRequestOptions, CanvaSortBy, CanvaThumbnail } from "./common"

export interface CanvaBrandTemplate {
  id: string
  title: string
  description?: string
  view_url: string
  /** Where a Canva user starts a new design from the template. */
  create_url: string
  /** Can be missing right after publishing: Canva generates it afterwards. */
  thumbnail?: CanvaThumbnail
  /** Unix timestamp, in seconds. */
  created_at: number
  /** Unix timestamp, in seconds. */
  updated_at: number
}

export interface CanvaListBrandTemplatesOptions extends CanvaRequestOptions {
  query?: string
  continuation?: string
  /** 1 to 100. Canva returns 25 by default. */
  limit?: number
  ownership?: CanvaOwnership
  sort_by?: CanvaSortBy
  /** `non_empty` keeps the templates that have autofill fields. */
  dataset?: "any" | "non_empty"
}

export interface CanvaPublishBrandTemplateInput {
  /** A draft of an existing brand template updates that template; any other design creates one. */
  design_id: string
}
